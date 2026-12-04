import assert from "node:assert/strict";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { hlCandleClose } from "@molpha/pm-markets";
import { hlMarketSpec } from "./create-market.js";
import { depositLiquidityInstruction, pmAmmProgram } from "@molpha/pm-markets";
import { hlRounds } from "./fixtures.js";
import { marketPda, PM_AMM_PROGRAM_ID } from "@molpha/pm-markets";

test("hlCandleClose reproduces the source the live S3 rounds signed", () => {
  const hl = hlRounds();
  const src = hlCandleClose("SOL", "1m", hl.candleStartMs);
  assert.equal(src.canonical, hl.canonical);
  assert.equal(src.idHex.replace(/^0x/, ""), hl.sourceId.replace(/^0x/, ""));
  assert.throws(() => hlCandleClose("SOL", "1h", hl.candleStartMs + 60_000), /not on the 1h grid/);
});

const base = {
  coin: "SOL",
  interval: "1h" as const,
  candleStartMs: Date.parse("2026-12-05T14:00:00Z"),
  op: "gt" as const,
  threshold: "140.25",
  fallback: new web3.PublicKey("FaLLback11111111111111111111111111111111111"),
  minSignatures: 3,
  priceBps: 5000,
  marketId: 7n,
  collateralMint: new web3.PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ"),
  nowSecs: Date.parse("2026-12-04T00:00:00Z") / 1000,
};

test("hlMarketSpec: end_ts is the candle close; name is derived", () => {
  const s = hlMarketSpec(base);
  assert.equal(s.endTs, Date.parse("2026-12-05T15:00:00Z") / 1000);
  assert.equal(s.name, "SOL 1h close above 140.25?");
  assert.equal(s.source.doc.output.type, "int256");
});

test("hlMarketSpec refuses a candle that closes too soon", () => {
  const closeSoon = Date.parse("2026-12-05T15:00:00Z") / 1000 - 300;
  assert.throws(() => hlMarketSpec({ ...base, nowSecs: closeSoon }), /pick one closing at least 600 s from now/);
});

test("deposit_liquidity accounts follow the pm-AMM IDL", async () => {
  const signer = web3.Keypair.generate().publicKey;
  const ix = await depositLiquidityInstruction(pmAmmProgram(new web3.Connection("http://127.0.0.1:8899")), signer, 7n, base.collateralMint, 1_000_000n);
  const market = marketPda(7n);
  const lp = web3.PublicKey.findProgramAddressSync([Buffer.from("lp"), market.toBuffer(), signer.toBuffer()], PM_AMM_PROGRAM_ID)[0];
  assert.equal(ix.programId.toBase58(), PM_AMM_PROGRAM_ID.toBase58());
  assert.deepEqual(ix.keys.map((k) => k.pubkey.toBase58()).slice(0, 2), [signer.toBase58(), market.toBase58()]);
  assert.equal(ix.keys[5]!.pubkey.toBase58(), lp.toBase58());
  assert.equal(ix.keys[0]!.isSigner, true);
  assert.equal(ix.data.readBigUInt64LE(8), 1_000_000n);
});
