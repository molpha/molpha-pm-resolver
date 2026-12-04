/**
 * Parity with the keeper: the app's browser builder must produce byte-identical instructions and
 * the same v1 size as `fixtures/keeper_create_v1.json` (which the Rust suite executes in LiteSVM).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { web3 } from "@anchor-lang/core";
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
