import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { allSignaturesValid, bindingFieldsFromSource, checkBinding, decodeWire, fromBase64, keypairMessageSigner, nextCandleStart, registryPda, signedWire, TEMPLATE_IDS, toBase64 } from "@molpha/pm-markets";
import { notResolvable, resetCounters, windowClosed } from "./markets.js";
import { harness, marketFixture, MINT, NOW, stubFetch, type Harness } from "./test-helpers.js";
import { parseClosesAt, specFor, TOOL_NAMES } from "./tools.js";

const owner = web3.Keypair.generate();
const OWNER_KEYPAIR = JSON.stringify(Array.from(owner.secretKey));
const outsider = web3.Keypair.generate();
const createArgs = { coin: "SOL", interval: "1h", op: "gt", threshold: "67.16" };

let h: Harness;
let unstub: () => void;

beforeEach(async () => {
  resetCounters();
  h = await harness({ OWNER_KEYPAIR });
  unstub = stubFetch(h.rec);
});

afterEach(async () => {
  unstub();
  await h.close();
  mock.timers.reset();
});

/**
 * Signs a returned unsigned transaction as an outside wallet would: `kp` signs the message (optionally
 * edited by `tweak`) into the first signer's slot.
 */
async function signAs(kp: web3.Keypair, unsigned: { transaction: string }, tweak?: (m: Uint8Array) => void): Promise<string> {
  const d = decodeWire(fromBase64(unsigned.transaction));
  const message = Uint8Array.from(d.messageBytes);
  tweak?.(message);
  const sig = await (await keypairMessageSigner(kp.secretKey))(message);
  return toBase64(signedWire({ messageBytes: message, signers: d.signers }, { [d.signers[0]!]: sig }));
}

test("lists exactly the market tools, and reports its signer", async () => {
  assert.deepEqual((await h.toolNames()).sort(), [...TOOL_NAMES].sort());
  const t = await h.call("list_market_templates", {});
  assert.equal(t.ok, true, JSON.stringify(t.value));
  assert.equal(t.value.signer, owner.publicKey.toBase58());
  assert.deepEqual((t.value.templates as Array<{ id: string }>).map((x) => x.id), [...TEMPLATE_IDS]);
  const rules = t.value.rules as { calendars: { cpiReleases: Record<string, string>; fomcMeetings: string[] } };
  assert.equal(rules.calendars.cpiReleases["2026-11"], "2026-12-10");
  assert.ok(rules.calendars.fomcMeetings.includes("2026-12-09"));
});

describe("market specs come from template parameters only", () => {
  test("with no close given, picks the next candle closing at least 10 minutes ahead, and the source is pinned", () => {
    const now = 1_796_383_000; // 10:56:40 UTC: the 10:00 candle closes in 3m20s, too soon
    const spec = specFor({ coin: "SOL", interval: "1h", op: "gt", threshold: "67.16" }, owner.publicKey, MINT, now);
    assert.equal(spec.endTs, nextCandleStart("1h", now * 1000) / 1000 + 3600);
    assert.ok(spec.endTs - now >= 600);
    assert.equal(checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [], observeAfter: spec.observeAfter!, observeBefore: 0 }).pinned, true);
    assert.ok(spec.fallbackResolver.equals(owner.publicKey));
  });

  test("takes closesAt as unix seconds or ISO 8601", () => {
    assert.equal(parseClosesAt("2026-12-05T15:00:00Z"), Date.parse("2026-12-05T15:00:00Z") / 1000);
    assert.equal(parseClosesAt("1796385600"), 1_796_385_600);
    assert.throws(() => parseClosesAt("tomorrow"), /ISO 8601/);
  });

  test("refuses what the program or pm-AMM would, as invalid_input", async () => {
    const r = await h.call("create_market", { ...createArgs, threshold: "67.123456", dryRun: true });
    assert.equal(r.ok, false);
    assert.equal(r.value.code, "invalid_input");
    assert.match(String(r.value.message), /4 decimals/);
  });
});

describe("the pinning gate", () => {
  test("a template market is pinned, an edited source is not", () => {
    assert.equal(marketFixture(owner.publicKey, { pinned: true }).summary.pinned, true);
    assert.equal(marketFixture(owner.publicKey, { pinned: false }).summary.pinned, false);
  });

  test("trade, resolve and redeem refuse an unpinned market before reading prices or paying", async () => {
    h.market = marketFixture(owner.publicKey, { pinned: false, closesInSecs: -7200 });
    const market = h.market.summary.market;
    for (const [tool, args] of [
      ["trade_market", { market, side: "yes", mode: "buy", amount: "1" }],
      ["resolve_market", { market }],
      ["redeem_market", { market }],
      ["trade_market", { market, side: "no", mode: "buy", amount: "1", owner: outsider.publicKey.toBase58() }],
    ] as const) {
      const r = await h.call(tool, args);
      assert.equal(r.value.code, "unpinned_market", tool);
    }
    assert.equal(h.rec.sent.length, 0);
    assert.equal(h.rec.gateway.length, 0);
  });

  test("a local trade refuses a market on another collateral, since the cap is in USDC", async () => {
    h.market = marketFixture(owner.publicKey, { pinned: true });
    (h.market.account as { collateralMint: web3.PublicKey }).collateralMint = web3.Keypair.generate().publicKey;
    const r = await h.call("trade_market", { market: h.market.summary.market, side: "yes", mode: "buy", amount: "1" });
    assert.equal(r.value.code, "collateral_mismatch");
    assert.equal(h.rec.sent.length, 0);
  });

  test("resolve refuses a market before its resolvable-from time, without asking the gateway", async () => {
    h.market = marketFixture(owner.publicKey, { pinned: true });
    const r = await h.call("resolve_market", { market: h.market.summary.market });
    assert.equal(r.value.code, "market_not_resolvable");
    assert.equal(h.rec.gateway.length, 0);
  });
});

describe("create_market with OWNER_KEYPAIR", () => {
  test("dry run builds the one v1 transaction and simulates it, signing nothing", async () => {
    const r = await h.call("create_market", { ...createArgs, dryRun: true });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.mode, "local");
    assert.equal(r.value.dryRun, true);
    assert.equal(r.value.template, "hl.candle.close@1");
    assert.equal(r.value.rule, "value > 67.16");
    assert.deepEqual(r.value.transaction, { version: 1, size: (r.value.transaction as { size: number }).size, signers: [owner.publicKey.toBase58()] });
    assert.equal((r.value.simulation as { unitsConsumed: number }).unitsConsumed, 171_000);
    assert.equal((h.rec.rpc[0]!.params[1] as { sigVerify: boolean }).sigVerify, false);
    assert.equal(h.rec.sent.length, 0);
  });

  test("live sends the transaction signed over its v1 message", async () => {
    const r = await h.call("create_market", { ...createArgs, liquidityUsdc: "10" });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.signature, "sig-1");
    assert.equal(r.value.createsToday, 1);
    const d = decodeWire(h.rec.sent[0]!);
    assert.deepEqual(d.signers, [owner.publicKey.toBase58()]);
    assert.ok(await allSignaturesValid(d));
  });

  test("refuses liquidity above the cap and creates past the daily cap, before signing", async () => {
    await h.close();
    h = await harness({ OWNER_KEYPAIR, MOLPHA_MARKET_MAX_LIQUIDITY_USDC: "5", MOLPHA_MARKET_MAX_CREATES_PER_DAY: "1" });
    assert.equal((await h.call("create_market", { ...createArgs, liquidityUsdc: "6" })).value.code, "market_cap_exceeded");
    assert.equal((await h.call("create_market", createArgs)).ok, true);
    assert.equal((await h.call("create_market", createArgs)).value.code, "market_cap_exceeded");
    assert.equal(h.rec.sent.length, 1);
  });

  test("refuses to run off devnet unless both program ids are set", async () => {
    await h.close();
    h = await harness({ OWNER_KEYPAIR }, { genesis: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d" });
    assert.equal((await h.call("create_market", { ...createArgs, dryRun: true })).value.code, "markets_unavailable");
  });

  test("MOLPHA_DRY_RUN makes writes previews, and refuses an explicit live call", async () => {
    await h.close();
    h = await harness({ OWNER_KEYPAIR, MOLPHA_DRY_RUN: "1" });
    assert.equal((await h.call("create_market", createArgs)).value.dryRun, true);
    assert.equal((await h.call("create_market", { ...createArgs, dryRun: false })).value.code, "dry_run_locked");
    assert.equal(h.rec.sent.length, 0);
  });
});

describe("templates beyond candles", () => {
  test("preview_market: CPI YoY closes before the release, settles after it, and previews the last released month", async () => {
    const r = await h.call("preview_market", { template: "bls.cpiYoy@1", month: "2026-11", op: "gt", threshold: "2.8" });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.template, "bls.cpiYoy@1");
    assert.deepEqual(r.value.templateParams, { month: "2026-11" });
    assert.equal(r.value.name, "CPI YoY, Nov 2026 above 2.8?");
    assert.equal(r.value.closesAt, "2026-12-10T13:20:00.000Z", "10 minutes before 08:30 EST on 2026-12-10");
    assert.equal(r.value.resolvableFrom, "2026-12-10T13:35:00.000Z");
    assert.equal(r.value.fallbackAfter, "2026-12-13T13:35:00.000Z");
    assert.equal((r.value.currentValue as { dataPoint: string }).dataPoint, "CPI YoY, Oct 2026");
    const asked = JSON.stringify(h.rec.gateway.find((g) => g.path === "/v1/source/preview")!.body);
    assert.ok(asked.includes("CUUR0000SA0?startyear=2025&endyear=2026") && asked.includes("M10"), asked.slice(0, 300));
  });

  test("create_market: a Fed target market is pinned; parameters a template refuses are invalid_input", async () => {
    const ok = await h.call("create_market", { template: "fed.target@1", meeting: "2026-12-09", bound: "upper", op: "lte", threshold: "3.75", dryRun: true });
    assert.equal(ok.ok, true, JSON.stringify(ok.value));
    assert.deepEqual(ok.value.templateParams, { meeting: "2026-12-09", bound: "upper" });
    assert.equal(ok.value.closesAt, "2026-12-09T18:50:00.000Z");
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ template: "fed.target@1", meeting: "2026-12-10", bound: "upper" }, /not the last day of a scheduled FOMC meeting/],
      [{ template: "treasury.yield@1", tenor: "10Y", date: "2026-12-05" }, /weekend/],
      [{ template: "bls.cpiYoy@1", month: "2026-10" }, /trading would close at 2026-11-10/],
      [{ template: "hl.candle.close@1" }, /needs coin and interval/],
    ];
    for (const [args, re] of bad) {
      const r = await h.call("create_market", { op: "gt", threshold: "1", ...args, dryRun: true });
      assert.equal(r.value.code, "invalid_input", JSON.stringify(args));
      assert.match(String(r.value.message), re);
    }
    const fund = await h.call("preview_market", { template: "hl.funding@1", coin: "btc", hour: "2026-12-04T18", op: "lt", threshold: "0" });
    assert.equal(fund.ok, true, JSON.stringify(fund.value));
    assert.deepEqual(fund.value.templateParams, { coin: "BTC", hour: "2026-12-04T18" });
    // The payment stamped 18:00 (for 17:00-18:00): trading stops when it is made.
    assert.equal(fund.value.closesAt, "2026-12-04T18:00:00.000Z");
    assert.equal(h.rec.sent.length, 0);
  });
});

describe("preview_market and duplicates", () => {
  test("compiles the spec, reads the latest closed candle, and prices the create and the round, sending nothing", async () => {
    const r = await h.call("preview_market", { ...createArgs, liquidityUsdc: "50" });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.rule, "value > 67.16");
    assert.deepEqual(r.value.currentValue, {
      ok: true,
      display: "65.998",
      dataPoint: "SOL 1h close, 2026-12-04 16:00 UTC",
      candleClosedAt: new Date(NOW * 1000).toISOString(),
    });
    const asked = h.rec.gateway.find((g) => g.path === "/v1/source/preview")!.body as { source: { request: { body: { req: { startTime: number } } } } };
    assert.equal(JSON.stringify(asked).includes(String((NOW - 3600) * 1000)), true, "the preview reads the 1h candle that closed at NOW");
    assert.deepEqual(r.value.duplicates, []);
    const cost = r.value.cost as Record<string, unknown>;
    assert.equal(cost.solLamports, "31000000");
    assert.equal(cost.liquidityUsdc, "50");
    assert.equal(cost.resolveRoundUsdc, "0.09", "base 0.05 + (3 + 1) * 0.01");
    assert.equal(cost.wallet, owner.publicKey.toBase58());
    assert.equal(h.rec.sent.length, 0);
  });

  test("without a wallet, the SOL cost is left out and says why", async () => {
    await h.close();
    h = await harness({});
    const r = await h.call("preview_market", createArgs);
    assert.equal(r.ok, true, JSON.stringify(r.value));
    const cost = r.value.cost as Record<string, unknown>;
    assert.equal(cost.solLamports, null);
    assert.match(String(cost.solNote), /owner/);
    assert.equal(r.value.fallbackResolver, null);
  });

  test("finds a market on the same candle and rule; create_market refuses it unless allowDuplicate", async () => {
    const existing = marketFixture(owner.publicKey, { pinned: true, closesInSecs: 7200 });
    h.markets = [existing.summary];
    const same = { ...createArgs, closesAt: existing.summary.endTs };
    const p = await h.call("preview_market", same);
    assert.deepEqual((p.value.duplicates as Array<{ market: string }>).map((d) => d.market), [existing.summary.market]);
    const refused = await h.call("create_market", { ...same, dryRun: true });
    assert.equal(refused.value.code, "duplicate_market");
    const other = await h.call("preview_market", { ...same, threshold: "70" });
    assert.deepEqual(other.value.duplicates, [], "another threshold is another market");
    const allowed = await h.call("create_market", { ...same, dryRun: true, allowDuplicate: true });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.value));
    assert.equal(h.rec.sent.length, 0);
  });
});

describe("unsigned mode: another wallet signs, send_market_transaction sends", () => {
  test("without OWNER_KEYPAIR a write needs `owner`", async () => {
    await h.close();
    h = await harness();
    assert.equal((await h.call("create_market", createArgs)).value.code, "owner_required");
  });

  test("create_market returns the unsigned v1 transaction; the signed one is sent byte for byte", async () => {
    const r = await h.call("create_market", { ...createArgs, owner: outsider.publicKey.toBase58() });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.mode, "unsigned");
    assert.equal(r.value.creator, outsider.publicKey.toBase58());
    assert.equal(r.value.createsToday, 0, "the caps and counters are for the local signer only");
    const unsigned = r.value.unsigned as { transaction: string; signers: string[]; version: number };
    assert.equal(unsigned.version, 1);
    const signed = await signAs(outsider, unsigned);
    const s = await h.call("send_market_transaction", { transaction: signed });
    assert.equal(s.ok, true, JSON.stringify(s.value));
    assert.equal(s.value.action, "create_market");
    assert.equal(toBase64(h.rec.sent[0]!), signed);
    assert.equal((await h.call("send_market_transaction", { transaction: signed })).value.code, "unknown_transaction", "sent once only");
  });

  test("refuses a transaction it did not prepare, a bad signature, and one past 90 seconds", async () => {
    const a = (await h.call("create_market", { ...createArgs, owner: outsider.publicKey.toBase58() })).value.unsigned as { transaction: string };
    const edited = await signAs(outsider, a, (m) => {
      m[m.length - 1]! ^= 1;
    });
    assert.equal((await h.call("send_market_transaction", { transaction: edited })).value.code, "unknown_transaction", "an edited message");
    assert.equal((await h.call("send_market_transaction", { transaction: a.transaction })).value.code, "invalid_signature", "unsigned bytes");
    assert.equal((await h.call("send_market_transaction", { transaction: await signAs(web3.Keypair.generate(), a) })).value.code, "invalid_signature", "another key");
    assert.equal((await h.call("send_market_transaction", { transaction: "not base64!" })).ok, false);
    const signed = await signAs(outsider, a);
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
    assert.equal((await h.call("send_market_transaction", { transaction: signed })).value.code, "unknown_transaction", "expired");
    assert.equal(h.rec.sent.length, 0);
  });
});

describe("resolve_market", () => {
  const roundFor = (m: ReturnType<typeof marketFixture>, patch: Record<string, unknown> = {}) => ({
    sourceId: `0x${Buffer.from(m.binding.sourceId).toString("hex")}`,
    valuePacked: `0x${"00".repeat(28)}000a3f00`,
    timestamp: (m.binding.observeAfter + 5) * 1000,
    registryVersion: 5,
    signaturesRequired: 3,
    signersBitmap: `0x${"00".repeat(31)}07`,
    s: `0x${"11".repeat(32)}`,
    commitmentAddr: `0x${"22".repeat(20)}`,
    ...patch,
  });

  test("dry run previews the source for free and prices the round, paying nothing", async () => {
    h.market = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    const r = await h.call("resolve_market", { market: h.market.summary.market, dryRun: true });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.expectedSide, "no", "65.998 is not above 67.16");
    assert.equal(r.value.roundPriceUsdc, "0.09", "base 0.05 + (3 + 1) * 0.01");
    assert.equal(r.value.signaturesRequired, 3);
    assert.deepEqual(h.rec.gateway.map((g) => g.path), ["/v1/source/preview"]);
    assert.equal(h.rec.sent.length, 0);
  });

  test("takes @molpha/mcp's flat round result as `attestation` and sends resolve", async () => {
    h.market = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    const now = h.market.binding.observeAfter + 10;
    await h.close();
    const market = h.market;
    h = await harness({ OWNER_KEYPAIR }, { now });
    h.market = market;
    const r = await h.call("resolve_market", { market: market.summary.market, attestation: { result: roundFor(market), payment: {} } });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    assert.equal(r.value.side, "no");
    assert.equal(r.value.valueDisplay, "67.1488", "0x0a3f00 at the template's 4 decimals");
    assert.equal(r.value.signature, "sig-1");
    assert.equal(h.rec.gateway.length, 0, "no preview and no payment when a round is given");
  });

  test("after a closing window, a round signed inside it still resolves; buying one and a late round are refused", async () => {
    const fixture = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    const until = fixture.binding.observeAfter + 120;
    const market = { ...fixture, binding: { ...fixture.binding, observeBefore: until }, summary: { ...fixture.summary, observeBefore: until } };
    await h.close();
    h = await harness({ OWNER_KEYPAIR }, { now: until + 600 });
    h.market = market;
    const buy = await h.call("resolve_market", { market: market.summary.market });
    assert.equal(buy.ok, false);
    assert.equal(buy.value.code, "window_closed");
    const late = await h.call("resolve_market", { market: market.summary.market, attestation: roundFor(market, { timestamp: (until + 1) * 1000 }) });
    assert.equal(late.ok, false);
    assert.equal(late.value.code, "round_not_usable");
    assert.match(String(late.value.message), /ObservedTooLate/);
    const inWindow = await h.call("resolve_market", { market: market.summary.market, attestation: roundFor(market) });
    assert.equal(inWindow.ok, true, JSON.stringify(inWindow.value));
    assert.equal(inWindow.value.side, "no");
    assert.equal(h.rec.gateway.length, 0, "nothing previewed or paid");
  });

  test("names the registry under MOLPHA_PROGRAM_ID, not the package default", async () => {
    const market = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    const custom = web3.Keypair.generate().publicKey;
    await h.close();
    h = await harness({ OWNER_KEYPAIR, MOLPHA_PROGRAM_ID: custom.toBase58() }, { now: market.binding.observeAfter + 10 });
    h.market = market;
    const r = await h.call("resolve_market", { market: market.summary.market, attestation: roundFor(market) });
    assert.equal(r.ok, true, JSON.stringify(r.value));
    const keys = web3.VersionedTransaction.deserialize(h.rec.sent[0]!).message.staticAccountKeys.map((k) => k.toBase58());
    assert.ok(keys.includes(registryPda(5, custom).toBase58()));
    assert.ok(!keys.includes(registryPda(5).toBase58()));
  });

  test("refuses a round on another source, and keeps it in the error", async () => {
    const market = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    await h.close();
    h = await harness({ OWNER_KEYPAIR }, { now: market.binding.observeAfter + 10 });
    h.market = market;
    const r = await h.call("resolve_market", { market: market.summary.market, attestation: roundFor(market, { sourceId: `0x${"33".repeat(32)}` }) });
    assert.equal(r.value.code, "round_not_usable");
    assert.match(String(r.value.message), /WrongSource/);
    assert.ok((r.value.details as { attestation?: unknown }).attestation);
  });

  test("in unsigned mode without an attestation, says how to get one from @molpha/mcp", async () => {
    const market = marketFixture(owner.publicKey, { pinned: true, closesInSecs: -600 });
    await h.close();
    h = await harness({}, { now: market.binding.observeAfter + 10 });
    h.market = market;
    const r = await h.call("resolve_market", { market: market.summary.market, owner: outsider.publicKey.toBase58() });
    assert.equal(r.value.code, "attestation_required");
    const d = r.value.details as { signaturesRequired: number; source: unknown };
    assert.equal(d.signaturesRequired, 3);
    assert.deepEqual(d.source, JSON.parse(new TextDecoder().decode(market.binding.preimage)));
  });
});

test("NOW is on the hour, so fixtures are stable", () => {
  assert.equal(NOW % 3600, 0);
});

describe("live markets (closing window)", () => {
  const hour = new Date((Math.floor(NOW / 3600) + 3) * 3600 * 1000).toISOString().slice(0, 13);
  const oiArgs = { template: "hl.openInterest@1" as const, coin: "BTC", hour, op: "gt" as const, threshold: "30000" };

  test("specFor reads at the hour, closes trading a minute before, and gives a 2-minute window", () => {
    const spec = specFor(oiArgs, owner.publicKey, MINT, NOW);
    const at = Date.parse(`${hour}:00:00Z`) / 1000;
    assert.equal(spec.endTs, at - 60);
    assert.equal(spec.observeAfter, at);
    assert.equal(spec.observeBefore, at + 120);
    const pin = checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [], observeAfter: at, observeBefore: at + 120 });
    assert.equal(pin.pinned, true, pin.issues.join("; "));
    assert.equal(checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [], observeAfter: at, observeBefore: 0 }).pinned, false);
  });

  test("preview_market shows resolvableUntil; a market on the same coin at another hour is not a duplicate", async () => {
    const spec = specFor(oiArgs, owner.publicKey, MINT, NOW);
    const base = marketFixture(owner.publicKey, { pinned: true }).summary;
    const sameSource = { ...base, sourceId: `0x${Buffer.from(spec.source.id).toString("hex")}`, ruleOp: "gt" as const, threshold: "30000" };
    h.markets = [{ ...sameSource, observeAfter: spec.observeAfter! + 3600, observeBefore: spec.observeBefore! + 3600 }];
    const other = await h.call("preview_market", oiArgs);
    assert.equal(other.ok, true, JSON.stringify(other.value));
    assert.equal(other.value.resolvableUntil, new Date(spec.observeBefore! * 1000).toISOString());
    assert.deepEqual(other.value.duplicates, [], "another hour is another market");
    h.markets = [{ ...sameSource, observeAfter: spec.observeAfter!, observeBefore: spec.observeBefore! }];
    const same = await h.call("preview_market", oiArgs);
    assert.equal((same.value.duplicates as unknown[]).length, 1);
    assert.equal(h.rec.sent.length, 0);
  });

  test("stablecoin supply and the Sky rate: an Ethereum window opens 20 minutes after the hour; specs are pinned", () => {
    const day = new Date((Math.floor(NOW / 86_400) + 2) * 86_400_000).toISOString().slice(0, 10);
    const at = Date.parse(`${day}T00:00:00Z`) / 1000;
    const cases = [
      [{ template: "token.supply@1" as const, chain: "solana" as const, token: "usdc", hour: `${day}T00`, op: "gt" as const, threshold: "8000000000" }, at, "int256"],
      [{ template: "token.supply@1" as const, chain: "ethereum" as const, token: "USDe", hour: `${day}T00`, op: "gt" as const, threshold: "4700000000.5" }, at + 1200, "uint256"],
      [{ template: "sky.savingsRate@1" as const, product: "susds" as const, hour: `${day}T00`, op: "gte" as const, threshold: "0.0375" }, at + 1200, "uint256"],
    ] as const;
    for (const [args, observeAfter, kind] of cases) {
      const spec = specFor(args, owner.publicKey, MINT, NOW);
      assert.equal(spec.endTs, at - 60, args.template);
      assert.equal(spec.observeAfter, observeAfter);
      assert.equal(spec.observeBefore, observeAfter + 120);
      assert.equal(bindingFieldsFromSource(spec.source).valueKind, kind);
      const pin = checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: kind, voidValues: [], observeAfter: spec.observeAfter, observeBefore: spec.observeBefore! });
      assert.equal(pin.pinned, true, pin.issues.join("; "));
    }
    assert.throws(() => specFor({ template: "token.supply@1", chain: "solana", token: "USDS", hour: `${day}T00`, op: "gt", threshold: "1" }, owner.publicKey, MINT, NOW), /token must be one of/);
    assert.throws(() => specFor({ template: "sky.savingsRate@1", product: "susds", hour: `${day}T00`, op: "gt", threshold: "-0.01" }, owner.publicKey, MINT, NOW), /non-negative/);
  });

  test("after the window only the fallback can settle: notResolvable names it, windowClosed is true", () => {
    const m = marketFixture(owner.publicKey, { pinned: true });
    const closedAt = NOW - 10;
    const live = { ...m, summary: { ...m.summary, observeAfter: closedAt - 120, observeBefore: closedAt } };
    assert.equal(windowClosed(live, NOW), true);
    assert.match(notResolvable(live, NOW)!, /closing window ended at .* only the fallback resolver/);
    assert.equal(windowClosed(live, closedAt), false, "the last second still counts");
    assert.equal(notResolvable(live, closedAt), null);
    assert.equal(windowClosed({ ...live, summary: { ...live.summary, observeBefore: 0 } }, NOW), false, "0 = no window");
  });
});
