import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { bytesToHex, defineSource, encodeInt256Decimal, hexToBytes, jsonPriceSource, sx } from "@molpha/sdk";
import { BN, coalitionKeyFor, evaluateRule, nodeSigners, preflight, type GatewayAttestation } from "@molpha/pm-markets";
import { fixturePath, ecbSubmit, hlRounds, registryV5 } from "./fixtures.js";
import { goldenResolve } from "./golden.js";
import { bindingWarnings, boundSource, nextStep, nextWindowStart, spendGate, windowClosed } from "./keeper.js";
import {
  BINDING_SOURCE_ID_OFFSET,
  BINDING_STATUS_LIVE,
  BINDING_STATUS_OFFSET,
  decodeBinding,
  resolverCoder,
  RESOLVER_IDL,
  type BindingView,
} from "@molpha/pm-markets";
import { StateFile } from "./state.js";

const int256 = (s: string) => encodeInt256Decimal(s, 4);

test("vendored resolver IDL matches the last anchor build", { skip: !existsSync(new URL("../../target/idl/molpha_resolver.json", import.meta.url)) }, () => {
  const built = JSON.parse(readFileSync(new URL("../../target/idl/molpha_resolver.json", import.meta.url), "utf8"));
  assert.deepEqual(RESOLVER_IDL, built);
});

test("Binding field offsets used by the getProgramAccounts filters", async () => {
  const sourceId = Array.from({ length: 32 }, (_, i) => i + 1);
  const preimage = Buffer.from('{"v":"1"}');
  const data = await resolverCoder.encode("Binding", {
    market: web3.Keypair.generate().publicKey,
    creator: web3.Keypair.generate().publicKey,
    source_id: sourceId,
    market_id: new BN(1000),
    end_ts: new BN(1_800_000_000),
    value_kind: { Int256: {} }, // Anchor 1.2 keeps variant names as declared
    rule_op: { Gt: {} },
    rule_threshold: Array.from(int256("72.5")),
    min_signatures: 3,
    observe_after: new BN(1_800_000_060),
    fallback_resolver: web3.PublicKey.default,
    fallback_after: new BN(0),
    status: { Live: {} },
    bump: 255,
    auth_bump: 254,
    observe_before: new BN(1_800_000_180),
    void_values: [Array.from(int256("-1"))],
    source_preimage: preimage,
  });
  assert.deepEqual([...data.subarray(BINDING_SOURCE_ID_OFFSET, BINDING_SOURCE_ID_OFFSET + 32)], sourceId);
  assert.equal(data[BINDING_STATUS_OFFSET], BINDING_STATUS_LIVE);
  const b = decodeBinding(web3.PublicKey.default, data);
  assert.equal(b.status, "live");
  assert.equal(b.valueKind, "int256");
  assert.equal(b.ruleOp, "gt");
  assert.equal(b.marketId, 1000n);
  assert.equal(b.observeAfter, 1_800_000_060);
  assert.equal(b.observeBefore, 1_800_000_180);
  assert.equal(b.legacy, false);
  assert.equal(b.fallbackResolver, null);
  assert.equal(b.voidValues.length, 1);
  assert.equal(Buffer.from(b.preimage).toString(), '{"v":"1"}');
});

test("coalition key from the registry equals the one a real submitter sent", () => {
  const { attestation, coalitionKey } = ecbSubmit();
  const ck = coalitionKeyFor(registryV5(), attestation);
  assert.equal(bytesToHex(ck.x), coalitionKey.x);
  assert.equal(bytesToHex(ck.y), coalitionKey.y);
});

test("coalition key refuses a registry of another version", () => {
  const { attestation } = ecbSubmit();
  assert.throws(() => coalitionKeyFor(registryV5(), { ...attestation, payload: { ...attestation.payload, registryVersion: 4 } }), /version/);
});

test("signed rule compare (rule.rs)", () => {
  assert.equal(evaluateRule("int256", "gt", int256("-1"), int256("-2")), true);
  assert.equal(evaluateRule("int256", "lt", int256("-1"), int256("1")), true);
  assert.equal(evaluateRule("uint256", "gt", int256("-1"), int256("1")), true, "unsigned reads -1 as huge");
  assert.equal(evaluateRule("int256", "eq", int256("72.597"), int256("72.597")), true);
  assert.throws(() => evaluateRule("word", "gt", int256("1"), int256("1")));
});

function hlBinding(threshold: string, edit: Partial<BindingView> = {}): { b: BindingView; rounds: GatewayAttestation[]; tsSecs: number } {
  const hl = hlRounds();
  const endTs = hl.candleStartMs / 1000 + 60;
  const b: BindingView = {
    address: web3.PublicKey.default,
    market: web3.PublicKey.default,
    creator: web3.PublicKey.default,
    sourceId: hexToBytes(hl.sourceId),
    marketId: 1000n,
    endTs,
    valueKind: "int256",
    ruleOp: "gt",
    ruleThreshold: int256(threshold),
    minSignatures: 3,
    observeAfter: endTs + 60,
    observeBefore: 0,
    fallbackResolver: null,
    fallbackAfter: 0,
    status: "live",
    legacy: false,
    voidValues: [],
    preimage: Buffer.from(hl.canonical),
    ...edit,
  };
  const rounds = hl.rounds.map((r) => r.attestation);
  return { b, rounds, tsSecs: Math.floor(rounds[0]!.payload.timestamp / 1000) };
}

test("every live HL round resolves the same side", () => {
  for (const [threshold, side] of [
    ["72.5", "yes"],
    ["72.6", "no"],
  ] as const) {
    const { b, rounds, tsSecs } = hlBinding(threshold);
    for (const r of rounds) assert.deepEqual(preflight(b, r, tsSecs + 5), { ok: true, side });
  }
});

test("preflight mirrors the resolve rejections", () => {
  const { b, rounds, tsSecs } = hlBinding("72.5");
  const r = rounds[0]!;
  const reason = (p: ReturnType<typeof preflight>) => (p.ok ? "ok" : p.reason.split(":")[0]);
  assert.equal(reason(preflight({ ...b, sourceId: new Uint8Array(32) }, r, tsSecs)), "WrongSource");
  assert.equal(reason(preflight({ ...b, minSignatures: 4 }, r, tsSecs)), "BelowMinSignatures");
  // Swap one of the 3 node bits for provider bit 64: the program counts nodes only.
  const low = Number.parseInt(r.signature.signersBitmap.slice(62), 16);
  const swapped = `${"0".repeat(46)}01${"0".repeat(14)}${(low & (low - 1)).toString(16).padStart(2, "0")}`;
  assert.equal(nodeSigners(swapped), 2);
  assert.equal(reason(preflight(b, { ...r, signature: { ...r.signature, signersBitmap: swapped } }, tsSecs)), "BelowMinSignatures");
  assert.equal(reason(preflight({ ...b, observeAfter: tsSecs + 1 }, r, tsSecs + 5)), "ObservedTooEarly");
  assert.equal(reason(preflight({ ...b, observeBefore: tsSecs - 1 }, r, tsSecs + 5)), "ObservedTooLate");
  assert.equal(reason(preflight({ ...b, observeBefore: tsSecs }, r, tsSecs + 5)), "ok", "the window's last second counts");
  assert.equal(reason(preflight(b, r, tsSecs - 61)), "TimestampInFuture");
  assert.equal(reason(preflight({ ...b, voidValues: [hexToBytes(r.payload.value)] }, r, tsSecs)), "FallbackValue");
});

test("the bound source is read back from the on-chain preimage", () => {
  const { b } = hlBinding("72.5");
  assert.equal(bytesToHex(boundSource(b).id), bytesToHex(b.sourceId));
  assert.throws(() => boundSource({ ...b, sourceId: new Uint8Array(32) }), /source ID/);
});

test("golden resolve instruction is current", async () => {
  const onDisk = JSON.parse(readFileSync(fixturePath("keeper_resolve_ix.json"), "utf8"));
  assert.deepEqual(await goldenResolve(), onDisk, "run `pnpm golden` and the Rust suite");
});

test("state file keeps paid attestations across restarts", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = `${mkdtempSync(`${tmpdir()}/keeper-`)}/state.json`;
  const r = hlRounds().rounds[0]!.attestation;
  const s = new StateFile(path);
  s.update("m1", { roundsPaid: 1, spentAtomic: "100000", attestation: r });
  s.update("m2", { roundsPaid: 1, spentAtomic: "100000" });
  const again = new StateFile(path);
  assert.deepEqual(again.get("m1").attestation, r);
  assert.equal(again.totalSpentAtomic(), 200_000n);
  assert.equal(again.get("unknown").roundsPaid, 0);
});

test("a dry run never pays, even with CONFIRM_SPEND=1", () => {
  const cfg = { confirmSpend: true, maxRoundUsdc: 200_000n, maxSpendUsdc: 1_000_000n };
  assert.match(spendGate(cfg, true, 100_000n, 0n, 3) ?? "", /^would pay 0\.1 USDC .*\(dry run\)$/);
  assert.equal(spendGate(cfg, false, 100_000n, 0n, 3), null, "pays only when not a dry run and confirmed");
  assert.match(spendGate({ ...cfg, confirmSpend: false }, false, 100_000n, 0n, 3) ?? "", /CONFIRM_SPEND=1/);
  assert.match(spendGate(cfg, false, 300_000n, 0n, 3) ?? "", /MAX_ROUND_USDC/);
  assert.match(spendGate(cfg, false, 100_000n, 950_000n, 3) ?? "", /MAX_SPEND_USDC/);
});

test("binding warnings: value kind, missing fallback words, tolerance mode", () => {
  const { b } = hlBinding("72.5");
  const src = boundSource(b);
  assert.deepEqual(bindingWarnings(b, src), [], "the HL binding matches its source");
  assert.match(bindingWarnings({ ...b, valueKind: "uint256" }, src)[0] ?? "", /value_kind is uint256, the source outputs int256/);

  // Policy source with a fallback of -1 (shape from molpha-scenarios `ecbPolicy("fallback")`).
  const http = (url: string) => sx.httpInput({ url, decode: sx.jsonDecode({ p: "$.p" }) });
  const candidate = (ref: string) => ({ value: sx.rescale(sx.num(sx.ref(ref)), { scale: 4 }), rules: [] });
  const policy = defineSource({
    inputs: { a: http("https://a.example/x"), b: http("https://b.example/x") },
    policy: {
      candidates: { a: candidate("a.p"), b: candidate("b.p") },
      combine: { op: "median", minQualifying: 2, maxSpreadBps: 10 },
      independence: "distinctHosts",
      fallback: sx.cst("-1"),
    },
    transform: sx.ref("$agg"),
    assert: [],
    output: { type: "int256", decimals: 4 },
  });
  const pb = { ...b, sourceId: policy.id, preimage: policy.bytes };
  assert.match(bindingWarnings(pb, policy).join("; "), /fallback words not in void_values/);
  assert.deepEqual(bindingWarnings({ ...pb, voidValues: [int256("-1")] }, policy), [], "-1 at 4 decimals is the one fallback word");

  const tolerance = jsonPriceSource({ url: "https://p.example/x", path: "$.price", valueIs: "string", decimals: 8, tolerance: { maxDeviationBps: 50, maxAgeMs: 3000 } });
  const tb = { ...b, sourceId: tolerance.id, preimage: tolerance.bytes };
  assert.match(bindingWarnings(tb, tolerance).join("; "), /tolerance mode with no closing window/);
  assert.deepEqual(bindingWarnings({ ...tb, observeBefore: tb.observeAfter + 120 }, tolerance), [], "a window pins a tolerance source");
});

test("a closed window stops the keeper before it pays; it wakes at the next window's start", () => {
  const b = { observeAfter: 1_000, observeBefore: 1_120, fallbackAfter: 87_400 };
  assert.equal(windowClosed(b, 1_120), null, "the last second is still open");
  assert.match(windowClosed(b, 1_121) ?? "", /closing window ended .* only the fallback resolver can settle it/);
  assert.equal(windowClosed({ ...b, observeBefore: 0 }, 10_000_000), null, "no window, never closed");
  assert.equal(nextWindowStart([b, { observeAfter: 900, observeBefore: 1_020 }, { observeAfter: 800, observeBefore: 0 }], 850), 900);
  assert.equal(nextWindowStart([b], 1_000), null, "a window already open is handled now, not waited for");
  assert.equal(nextWindowStart([{ observeAfter: 2_000, observeBefore: 0 }], 0), null, "dated markets keep the poll interval");
});

test("after the window closes, a cached round signed inside it is still submitted; only buying stops", () => {
  const { b: open, rounds, tsSecs } = hlBinding("72.5");
  const b = { ...open, observeAfter: tsSecs - 30, observeBefore: tsSecs + 30, fallbackAfter: tsSecs + 86_400 };
  const r = rounds[0]!;
  const late = tsSecs + 600;
  assert.deepEqual(nextStep(b, r, late), { kind: "submit", attestation: r });
  assert.deepEqual(nextStep(b, undefined, tsSecs + 5), { kind: "buy", dropped: undefined });
  const none = nextStep(b, undefined, late);
  assert.equal(none.kind, "closed");
  const tooLate = nextStep({ ...b, observeAfter: tsSecs - 90, observeBefore: tsSecs - 1 }, r, late);
  assert.equal(tooLate.kind, "closed", "a round signed after the window is dropped, and none is bought");
  assert.match(tooLate.dropped ?? "", /^ObservedTooLate/);
});
