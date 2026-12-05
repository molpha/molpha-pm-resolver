/**
 * Parity with the keeper: the app's browser builder must produce byte-identical instructions and
 * the same v1 size as `fixtures/keeper_create_v1.json` (which the Rust suite executes in LiteSVM).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { web3, type BorshInstructionCoder } from "@anchor-lang/core";
import { encodeInt256Decimal, parseCanonicalSource } from "@molpha/sdk";
import { createMarketV1Message, resolverProgram } from "./market";

const fixtures = join(import.meta.dirname, "../../../../fixtures");
const read = (name: string) => JSON.parse(readFileSync(join(fixtures, name), "utf8"));

test("create transaction matches the keeper golden", async () => {
  const golden = read("keeper_create_v1.json");
  const hl = read("hl_sol_1m_rounds.json");
  const program = resolverProgram(new web3.Connection("http://127.0.0.1:8899"));
  const { instructions, size } = await createMarketV1Message(
    program,
    new web3.PublicKey(golden.creator),
    {
      marketId: BigInt(golden.marketId),
      endTs: hl.candleStartMs / 1000 + 60,
      source: parseCanonicalSource(hl.canonical),
      ruleOp: "gt",
      threshold: encodeInt256Decimal("72.5", 4),
      minSignatures: 3,
      fallbackResolver: new web3.PublicKey("FaLLback11111111111111111111111111111111111"),
      name: "EUR/USD above 1.0000?",
      initialPriceBps: 5000,
      collateralMint: new web3.PublicKey(golden.collateralMint),
    },
    { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: BigInt(0) },
  );
  assert.equal(size, golden.v1Size);
  assert.equal(instructions.length, golden.instructions.length);
  instructions.forEach((ix, i) => {
    const g = golden.instructions[i];
    assert.equal(ix.programId.toBase58(), g.programId, `ix ${i} program`);
    assert.deepEqual(
      ix.keys.map((k) => ({ pubkey: k.pubkey.toBase58(), isSigner: k.isSigner, isWritable: k.isWritable })),
      g.keys,
      `ix ${i} keys`,
    );
    assert.equal(Buffer.from(ix.data).toString("hex"), g.data, `ix ${i} data`);
  });
});

test("legacy create: begin, append + create, every transaction within 1232 bytes", async () => {
  const { LEGACY_MAX_TRANSACTION_SIZE, BEGIN_CHUNK, createMarketLegacyTransactions, depositLiquidityInstruction, pmAmmProgram } = await import("./market");
  const golden = read("keeper_create_v1.json");
  const hl = read("hl_sol_1m_rounds.json");
  const conn = new web3.Connection("http://127.0.0.1:8899");
  const program = resolverProgram(conn);
  const creator = new web3.PublicKey(golden.creator);
  const mint = new web3.PublicKey(golden.collateralMint);
  const spec = {
    marketId: BigInt(golden.marketId),
    endTs: hl.candleStartMs / 1000 + 60,
    source: parseCanonicalSource(hl.canonical),
    ruleOp: "gt" as const,
    threshold: encodeInt256Decimal("72.5", 4),
    minSignatures: 3,
    fallbackResolver: new web3.PublicKey("FaLLback11111111111111111111111111111111111"),
    name: "EUR/USD above 1.0000?",
    initialPriceBps: 5000,
    collateralMint: mint,
  };
  const coder = program.coder.instruction as BorshInstructionCoder;
  const bh = "11111111111111111111111111111111";
  const deposit = await depositLiquidityInstruction(pmAmmProgram(conn), creator, spec.marketId, mint, BigInt(100_000_000));

  for (const extra of [[], [deposit]]) {
    const txs = await createMarketLegacyTransactions(program, creator, spec, bh, extra);
    const sizes = txs.map((t) => 1 + 64 + t.serializeMessage().length);
    assert.ok(sizes.every((s) => s <= LEGACY_MAX_TRANSACTION_SIZE), `sizes ${sizes}`);
    // Resolver instructions in order: begin_binding, append_preimage, create_market.
    const names = txs.flatMap((t) =>
      t.instructions.filter((ix) => ix.programId.equals(program.programId)).map((ix) => coder.decode(ix.data)?.name),
    );
    assert.deepEqual(names, ["beginBinding", "appendPreimage", "createMarket"]);
    // The chunks rebuild the exact canonical source.
    const chunks = txs.flatMap((t) =>
      t.instructions
        .filter((ix) => ix.programId.equals(program.programId))
        .map((ix) => coder.decode(ix.data))
        .flatMap((d) => {
          const data = d?.data as { args?: { binding: { sourcePreimage: Buffer }; preimageLen: number }; chunk?: Buffer };
          if (d?.name === "beginBinding") {
            assert.equal(data.args!.preimageLen, spec.source.bytes.length);
            assert.equal(data.args!.binding.sourcePreimage.length, BEGIN_CHUNK);
            return [data.args!.binding.sourcePreimage];
          }
          return d?.name === "appendPreimage" ? [data.chunk!] : [];
        }),
    );
    assert.deepEqual(new Uint8Array(Buffer.concat(chunks)), spec.source.bytes);
    console.log(`legacy create${extra.length ? " + liquidity" : ""}: ${txs.length} transactions, ${sizes.join(" / ")} bytes`);
  }
});

test("fixtures/app_create_legacy.json is current (the Rust suite runs it)", async () => {
  const { goldenLegacyCreate, LEGACY_GOLDEN_PATH } = await import("./legacy-golden");
  assert.deepEqual(await goldenLegacyCreate(), JSON.parse(readFileSync(LEGACY_GOLDEN_PATH, "utf8")));
});

test("every template: the create form's spec fits one v1 transaction and the legacy split, preimage whole", async () => {
  const { buildSpec } = await import("./create");
  const { LEGACY_MAX_TRANSACTION_SIZE, createMarketLegacyTransactions } = await import("./market");
  const now = Date.UTC(2026, 11, 5, 12) / 1000;
  const conn = new web3.Connection("http://127.0.0.1:8899");
  const program = resolverProgram(conn);
  const coder = program.coder.instruction as BorshInstructionCoder;
  const creator = web3.Keypair.generate().publicKey;
  const base = { minSignatures: 3, fallback: creator.toBase58(), name: "", priceBps: 5000, liquidity: 0, collateralMint: web3.Keypair.generate().publicKey };
  const cases: [Record<string, unknown>, string][] = [
    [{ template: "hl.candle.close@1", coin: "SOL", interval: "1h", candleStartMs: Date.UTC(2026, 11, 5, 17) }, "63.5"],
    [{ template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00" }, "0.0000125"],
    [{ template: "bls.value@1", series: "unemployment", month: "2026-12" }, "4.5"],
    [{ template: "bls.cpiYoy@1", month: "2026-11" }, "3.1"],
    [{ template: "fed.target@1", meeting: "2026-12-09", bound: "upper" }, "3.75"],
    [{ template: "treasury.yield@1", tenor: "10Y", date: "2026-12-07" }, "4.25"],
    [{ template: "rates.overnight@1", rate: "sofr", date: "2026-12-07" }, "3.9"],
  ];
  for (const [params, threshold] of cases) {
    const spec = buildSpec({ ...base, params, op: "gt", threshold }, 7n, now);
    assert.ok(spec.observeAfter! > spec.endTs && spec.fallbackAfter! > spec.observeAfter!, String(params.template));
    const { instructions, size } = await createMarketV1Message(program, creator, spec, { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: BigInt(0) });
    const init = coder.decode(instructions.find((ix) => ix.programId.equals(program.programId))!.data);
    assert.equal(init?.name, "initBinding");
    assert.deepEqual(new Uint8Array((init!.data as { args: { sourcePreimage: Buffer } }).args.sourcePreimage), spec.source.bytes, String(params.template));
    const txs = await createMarketLegacyTransactions(program, creator, spec, "11111111111111111111111111111111", []);
    const sizes = txs.map((t) => 1 + 64 + t.serializeMessage().length);
    assert.ok(sizes.every((s) => s <= LEGACY_MAX_TRANSACTION_SIZE), `${params.template} legacy sizes ${sizes}`);
    console.log(`${params.template}: preimage ${spec.source.bytes.length} B, v1 ${size} B, legacy ${sizes.join(" / ")} B`);
  }
});
