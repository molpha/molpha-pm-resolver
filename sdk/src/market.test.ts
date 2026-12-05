import assert from "node:assert/strict";
import { test } from "node:test";
import { web3, type BorshInstructionCoder } from "@anchor-lang/core";
import { createKeyPairFromBytes, getAddressFromPublicKey, signBytes } from "@solana/kit";
import { buildCreateMarket, createMarketV1Message, V1_MAX_TRANSACTION_SIZE } from "./market.js";
import { resolverProgram } from "./programs.js";
import { candleStartOf, lastClosedCandleStart, nextCandleStart, templateMarketSpec } from "./spec.js";
import { checkBinding } from "./templates.js";
import { GOLDEN_CREATOR, GOLDEN_FALLBACK, GOLDEN_MINT, goldenSpec, ixJson, readJson } from "./test-fixtures.js";
import { allSignaturesValid, decodeWire, signedWire } from "./tx.js";

const conn = new web3.Connection("http://127.0.0.1:8899");
const blockhash = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };

test("the create is byte-identical to the keeper's golden create the Rust suite runs", async () => {
  const golden = readJson<{ v1Size: number; instructions: unknown[] }>("keeper_create_v1.json");
  const { instructions, size } = await createMarketV1Message(resolverProgram(conn), GOLDEN_CREATOR, goldenSpec(), blockhash);
  assert.deepEqual(instructions.map(ixJson), golden.instructions);
  assert.equal(size, golden.v1Size);
  const built = await buildCreateMarket(conn, resolverProgram(conn).programId, GOLDEN_CREATOR, goldenSpec(), blockhash);
  assert.equal(built.size, golden.v1Size);
  assert.deepEqual(built.signers, [GOLDEN_CREATOR.toBase58()]);
  assert.equal(built.version, 1);
});

test("with liquidity the create still fits one v1 transaction", async () => {
  const built = await buildCreateMarket(conn, resolverProgram(conn).programId, GOLDEN_CREATOR, goldenSpec(), blockhash, 10_000_000n);
  assert.ok(built.size <= V1_MAX_TRANSACTION_SIZE, `${built.size} B`);
  assert.equal(built.liquidityAtomic, "10000000");
});

test("a signed create decodes back and its signature verifies", async () => {
  const kp = web3.Keypair.generate();
  const signer = await createKeyPairFromBytes(kp.secretKey);
  const creator = new web3.PublicKey(await getAddressFromPublicKey(signer.publicKey));
  const built = await buildCreateMarket(conn, resolverProgram(conn).programId, creator, goldenSpec(), blockhash);
  const sig = new Uint8Array(await signBytes(signer.privateKey, built.messageBytes));
  const wire = signedWire(built, { [creator.toBase58()]: sig });
  const d = decodeWire(wire);
  assert.deepEqual(d.messageBytes, built.messageBytes);
  assert.equal(await allSignaturesValid(d), true);
  assert.equal(await allSignaturesValid(decodeWire(built.unsignedWire)), false, "unsigned");
  const forged = Uint8Array.from(sig);
  forged[0] = forged[0]! ^ 1;
  assert.equal(await allSignaturesValid(decodeWire(signedWire(built, { [creator.toBase58()]: forged }))), false, "tampered");
});

const NOW = 1_796_380_000; // 2026-12-04 10:26:40 UTC
const base = { coin: "SOL", interval: "1h" as const, op: "gt" as const, threshold: "67.16", fallbackResolver: GOLDEN_FALLBACK, collateralMint: GOLDEN_MINT };

test("a template spec is pinned and closes with its candle", async () => {
  const start = nextCandleStart("1h", NOW * 1000);
  const spec = templateMarketSpec({ ...base, candleStartMs: start, marketId: 7n }, NOW);
  assert.equal(spec.endTs, (start + 3_600_000) / 1000);
  assert.equal(spec.name, "SOL 1h close above 67.16?");
  assert.equal(spec.minSignatures, 3);
  assert.equal(checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [], observeAfter: 0, observeBefore: 0 }).pinned, true);
  const byClose = templateMarketSpec({ ...base, closesAt: spec.endTs, marketId: 7n }, NOW);
  assert.equal(byClose.source.canonical, spec.source.canonical);
  await buildCreateMarket(conn, resolverProgram(conn).programId, GOLDEN_CREATOR, spec, blockhash);
});

test("template specs refuse what the program or pm-AMM would", () => {
  const start = nextCandleStart("1h", NOW * 1000);
  const ok = { ...base, candleStartMs: start };
  const bad: [string, object, RegExp][] = [
    ["too far", { candleStartMs: start + 31 * 86_400_000 }, /within 30 days/],
    ["off grid", { candleStartMs: start + 1 }, /grid/],
    ["both times", { closesAt: start / 1000 + 3600 }, /one of them/],
    ["15m", { interval: "15m" }, /interval must be one of 1h, 4h, 1d/],
    ["threshold", { threshold: "67.123456" }, /at most 4 decimals/],
    ["min sigs below the floor", { minSignatures: 1 }, /2 to 64/],
    ["no fallback", { fallbackResolver: web3.PublicKey.default }, /fallback resolver is required/],
    ["price", { initialPriceBps: 50 }, /100 to 9900/],
    ["name", { name: "x".repeat(65) }, /64 bytes/],
    ["op", { op: "ne" }, /op must be one of/],
  ];
  for (const [what, patch, re] of bad) assert.throws(() => templateMarketSpec({ ...ok, ...patch } as never, NOW), re, what);
  assert.throws(() => candleStartOf({ interval: "1h" }), /one of them/);
  // The 10:00 candle closes at 11:00; at 10:56:40 that is under the 10-minute lead.
  assert.throws(() => templateMarketSpec({ ...ok, candleStartMs: Math.floor(NOW / 3600) * 3_600_000 }, NOW + 1800), /closing at least 10 minutes/);
});

test("lastClosedCandleStart is the candle that closed at or before now", () => {
  const h = 3_600_000;
  assert.equal(lastClosedCandleStart("1h", 10 * h), 9 * h, "on the boundary, the candle that just closed");
  assert.equal(lastClosedCandleStart("1h", 10 * h + 1), 9 * h);
  assert.equal(lastClosedCandleStart("1d", 3 * 24 * h + 5), 2 * 24 * h);
});


test("every template's create encodes its whole preimage (past Anchor's 1000-byte buffer) and fits one v1 transaction", async () => {
  const program = resolverProgram(conn);
  const now = 1_796_400_000; // 2026-12-04 16:00 UTC
  const params = [
    { template: "hl.funding@1", coin: "BTC", hour: "2026-12-05T00" },
    { template: "bls.value@1", series: "cpi", month: "2026-12" },
    { template: "bls.cpiYoy@1", month: "2026-11" },
    { template: "fed.target@1", meeting: "2026-12-09", bound: "upper" },
    { template: "treasury.yield@1", tenor: "10Y", date: "2026-12-07" },
    { template: "rates.overnight@1", rate: "sofr", date: "2026-12-07" },
  ] as const;
  for (const p of params) {
    const spec = templateMarketSpec({ op: "gt", threshold: "1", params: p, fallbackResolver: GOLDEN_FALLBACK, collateralMint: GOLDEN_MINT, marketId: 41n, name: "x".repeat(64) }, now);
    const { instructions, size } = await createMarketV1Message(program, GOLDEN_CREATOR, spec, blockhash);
    const decoded = (program.coder.instruction as BorshInstructionCoder).decode(Buffer.from(instructions[0]!.data)) as { name: string; data: { args: { sourcePreimage: Buffer } } };
    assert.equal(decoded.name, "initBinding", p.template);
    assert.deepEqual(Uint8Array.from(decoded.data.args.sourcePreimage), spec.source.bytes, p.template);
    assert.ok(size <= V1_MAX_TRANSACTION_SIZE, `${p.template}: ${size} B`);
  }
});
