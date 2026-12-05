import assert from "node:assert/strict";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { BN, preflight } from "./attestation.js";
import { initBindingInstruction, migrateBindingInstruction, type MarketSpec } from "./market.js";
import { BINDING_LEGACY_PREFIX, decodeBinding, legacyBindingLen, resolverCoder, resolverProgram, type BindingView } from "./programs.js";
import { defaultNameFor, templateMarketSpec } from "./spec.js";
import { bindingWarnings } from "./source.js";
import { buildSource, checkBinding, hlCandleClose, hourSecs, latestPublished, recognizeSource } from "./templates.js";
import { hlRounds } from "./test-fixtures.js";

const conn = new web3.Connection("http://127.0.0.1:8899");
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;
const NOW = utc(2026, 12, 5, 12);
const base = { op: "gt" as const, fallbackResolver: web3.Keypair.generate().publicKey, collateralMint: web3.Keypair.generate().publicKey, marketId: 9n };
const oiSpec = () => templateMarketSpec({ ...base, params: { template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-10T18" }, threshold: "30000" }, NOW);
const bindingOf = (s: MarketSpec) => ({
  preimage: s.source.bytes,
  endTs: s.endTs,
  valueKind: "int256" as const,
  voidValues: [] as Uint8Array[],
  observeAfter: s.observeAfter!,
  observeBefore: s.observeBefore ?? 0,
});

test("open interest: trading closes a minute before the hour, rounds count for 2 minutes from it", () => {
  const s = oiSpec();
  const at = utc(2026, 12, 10, 18);
  assert.equal(s.endTs, at - 60);
  assert.equal(s.observeAfter, at);
  assert.equal(s.observeBefore, at + 120);
  assert.equal(s.fallbackAfter, at + 86_400);
  assert.equal(s.source.doc.aggregation?.mode, "tolerance");
  // Same source for every hour of one coin: the window is what tells markets apart.
  const other = templateMarketSpec({ ...base, params: { template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-11T09" }, threshold: "1" }, NOW);
  assert.equal(other.source.canonical, s.source.canonical);
  assert.equal(latestPublished({ template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-10T18" }, NOW)?.template, "hl.openInterest@1");
  // Dated templates carry no window.
  const fund = templateMarketSpec({ ...base, params: { template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00" }, threshold: "0" }, NOW);
  assert.equal(fund.observeBefore, 0);
});

test("checkBinding: a live source is pinned only by the template's window at its hour", () => {
  const b = bindingOf(oiSpec());
  const ok = checkBinding(b);
  assert.equal(ok.pinned, true, ok.issues.join("; "));
  assert.equal(ok.match?.windowSecs, 120);
  assert.deepEqual(ok.match?.params, { template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-10T18" });

  const open = checkBinding({ ...b, observeBefore: 0 });
  assert.equal(open.pinned, false);
  assert.match(open.issues.join(" "), /no closing window/);
  const wide = checkBinding({ ...b, observeBefore: b.observeAfter + 600 });
  assert.match(wide.issues.join(" "), /closing window is 600 s, the template's is 120 s/);
  // Off the hour: the source is not recognised at all.
  assert.equal(checkBinding({ ...b, observeAfter: b.observeAfter + 1, observeBefore: b.observeBefore + 1 }).match, null);
  assert.equal(recognizeSource(b.preimage), null, "a live source needs the binding's hour");
  const late = checkBinding({ ...b, endTs: b.observeAfter });
  assert.match(late.issues.join(" "), /outcome is known while trading is open/);

  // A dated template with a window is not what the template builds.
  const candle = hlCandleClose("SOL", "1h", utc(2026, 12, 6, 0) * 1000);
  const dated = checkBinding({ preimage: candle.bytes, endTs: utc(2026, 12, 6, 1), valueKind: "int256", voidValues: [], observeAfter: utc(2026, 12, 6, 1, 1), observeBefore: utc(2026, 12, 6, 1, 3) });
  assert.match(dated.issues.join(" "), /closing window the template does not use/);
});

test("bindingWarnings: tolerance mode is a warning only without a window", () => {
  const src = buildSource({ template: "hl.openInterest@1", coin: "ETH", hour: "2026-12-10T18" });
  const b = { valueKind: "int256" as const, voidValues: [] as Uint8Array[] };
  assert.deepEqual(bindingWarnings({ ...b, observeBefore: 1 }, src), []);
  assert.match(bindingWarnings({ ...b, observeBefore: 0 }, src).join(" "), /tolerance mode with no closing window/);
});

test("preflight: a round after observe_before is refused; another helps only while the window is open", () => {
  const a = hlRounds().rounds[0]!.attestation;
  const ts = Math.floor(a.payload.timestamp / 1000);
  const b = {
    sourceId: Uint8Array.from(Buffer.from(a.payload.sourceId.replace(/^0x/, ""), "hex")),
    minSignatures: 3,
    observeAfter: ts - 60,
    observeBefore: ts,
    voidValues: [],
    valueKind: "int256",
    ruleOp: "gt",
    ruleThreshold: new Uint8Array(32),
  } as unknown as BindingView;
  assert.equal(preflight(b, a, ts + 5).ok, true, "the last second counts");
  const lateOpen = preflight({ ...b, observeBefore: ts - 1 }, a, ts - 1);
  assert.deepEqual(lateOpen, { ok: false, reason: `ObservedTooLate: round at ${ts}, observe_before ${ts - 1}`, retry: true });
  const lateClosed = preflight({ ...b, observeBefore: ts - 1 }, a, ts + 5);
  assert.equal(lateClosed.ok, false);
  assert.equal(!lateClosed.ok && lateClosed.retry, false);
  assert.equal(preflight({ ...b, observeBefore: 0 }, a, ts + 5).ok, true, "0 = no window");
});

test("init args carry observe_before and refuse a window outside 30 s to 1 h", async () => {
  const s = oiSpec();
  const creator = web3.Keypair.generate().publicKey;
  const ix = await initBindingInstruction(resolverProgram(conn), creator, s);
  assert.ok(ix.data.length > 100);
  for (const w of [29, 3601]) {
    await assert.rejects(initBindingInstruction(resolverProgram(conn), creator, { ...s, observeBefore: s.observeAfter! + w }), /observeBefore must be 0 or 30 s to 3600 s/);
  }
  const mig = await migrateBindingInstruction(resolverProgram(conn), creator, web3.Keypair.generate().publicKey);
  assert.equal(mig.keys.length, 3);
});

test("decodeBinding reads a binding in the layout before observe_before as one with no window", async () => {
  const s = oiSpec();
  const fields = {
    market: web3.Keypair.generate().publicKey,
    creator: web3.Keypair.generate().publicKey,
    source_id: Array.from(s.source.id),
    market_id: new BN(5),
    end_ts: new BN(s.endTs),
    value_kind: { Int256: {} },
    rule_op: { Gt: {} },
    rule_threshold: Array.from(s.threshold),
    min_signatures: 3,
    observe_after: new BN(s.observeAfter!),
    fallback_resolver: base.fallbackResolver,
    fallback_after: new BN(s.fallbackAfter!),
    status: { Live: {} },
    bump: 255,
    auth_bump: 254,
    observe_before: new BN(s.observeBefore!),
    void_values: [Array(32).fill(9)],
    source_preimage: Buffer.from(s.source.bytes),
  };
  const current = await resolverCoder.encode("Binding", fields);
  const addr = web3.Keypair.generate().publicKey;
  const now = decodeBinding(addr, current);
  assert.equal(now.legacy, false);
  assert.equal(now.observeBefore, hourSecs("2026-12-10T18") + 120);
  assert.equal(legacyBindingLen(current), null);

  const old = Buffer.concat([current.subarray(0, BINDING_LEGACY_PREFIX), current.subarray(BINDING_LEGACY_PREFIX + 8)]);
  assert.equal(legacyBindingLen(old), old.length);
  const was = decodeBinding(addr, old);
  assert.equal(was.legacy, true);
  assert.equal(was.observeBefore, 0);
  assert.equal(was.observeAfter, now.observeAfter);
  assert.deepEqual(was.preimage, now.preimage);
  assert.deepEqual(was.voidValues, now.voidValues);
  assert.equal(was.fallbackAfter, now.fallbackAfter);
});

test("default names keep the rule and threshold: an open-interest name puts its hour last, a long one is shortened in its description", () => {
  assert.equal(oiSpec().name, "BTC open interest above 30000 at 2026-12-10 18:00 UTC?");
  const long = defaultNameFor({ template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-10T18" }, "gte", "123456789.123456789012");
  assert.ok(new TextEncoder().encode(long).length <= 64);
  assert.match(long, /… at or above 123456789\.123456789012 at 2026-12-10 18:00 UTC\?$/);
});
