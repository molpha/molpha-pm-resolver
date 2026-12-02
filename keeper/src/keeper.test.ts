import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { BN, web3 } from "@anchor-lang/core";
import { bytesToHex, encodeInt256Decimal, hexToBytes } from "@molpha/sdk";
import { coalitionKeyFor, evaluateRule, preflight, type GatewayAttestation } from "./attestation.js";
import { fixturePath, ecbSubmit, hlRounds, registryV5 } from "./fixtures.js";
import { goldenResolve } from "./golden.js";
import { boundSource, spendGate } from "./keeper.js";
import {
  BINDING_SOURCE_ID_OFFSET,
  BINDING_STATUS_LIVE,
  BINDING_STATUS_OFFSET,
  decodeBinding,
  resolverCoder,
  RESOLVER_IDL,
  type BindingView,
} from "./programs.js";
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
    preimage_len: preimage.length,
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
    fallbackResolver: null,
    fallbackAfter: 0,
    status: "live",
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
  assert.equal(reason(preflight({ ...b, observeAfter: tsSecs + 1 }, r, tsSecs + 5)), "ObservedTooEarly");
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
