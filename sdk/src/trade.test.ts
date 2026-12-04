import assert from "node:assert/strict";
import { test } from "node:test";
import anchor, { web3 } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PROTOCOL_DAO, type MarketAccount } from "@pm-amm/sdk";
import { marketPda, PM_AMM_PROGRAM_ID } from "./programs.js";
import { buildRedeem, buildTrade, estimateTrade, quoteTrade } from "./trade.js";
import { fakeConnection } from "./test-fixtures.js";
import { decodeWire } from "./tx.js";

const BN = anchor.BN;
const NOW = 1_796_380_000;
const owner = web3.Keypair.generate().publicKey;
const authority = web3.Keypair.generate().publicKey;
const mint = web3.Keypair.generate().publicKey;
const market = marketPda(99n);
const yesMint = web3.PublicKey.findProgramAddressSync([Buffer.from("yes_mint"), market.toBuffer()], PM_AMM_PROGRAM_ID)[0];
const noMint = web3.PublicKey.findProgramAddressSync([Buffer.from("no_mint"), market.toBuffer()], PM_AMM_PROGRAM_ID)[0];
/** I80F48 fixed point: value × 2^48. */
const fx = (v: number) => new BN((BigInt(Math.round(v * 1e6)) * (1n << 48n) / 1_000_000n).toString());

function account(patch: Partial<MarketAccount> = {}): MarketAccount {
  return {
    authority,
    marketId: new BN(99),
    collateralMint: mint,
    yesMint,
    noMint,
    vault: web3.Keypair.generate().publicKey,
    startTs: new BN(NOW - 3600),
    endTs: new BN(NOW + 3600),
    lZero: fx(1_000_000),
    reserveYes: fx(50_000_000),
    reserveNo: fx(50_000_000),
    lastAccrualTs: new BN(NOW),
    resolved: false,
    winningSide: 0,
    initialPriceBps: 5000,
    ...patch,
  } as unknown as MarketAccount;
}

const ata = (o: web3.PublicKey, m: web3.PublicKey) => getAssociatedTokenAddressSync(m, o, true);
const blockhash = async () => ({ blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 1 });

/** Program ids of the compiled instructions, from the message's static keys. */
function programs(messageBytes: Uint8Array): string[] {
  const msg = web3.VersionedMessage.deserialize(messageBytes);
  return msg.compiledInstructions.map((ix) => msg.staticAccountKeys[ix.programIdIndex]!.toBase58());
}

test("a first buy creates the trader's and the fee accounts, swaps, and closes the unused side", async () => {
  const conn = fakeConnection({ getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map(() => null), getLatestBlockhash: blockhash });
  const tx = await buildTrade(conn, account(), { owner, market, side: "yes", mode: "buy", amountIn: 5_000_000n, minOutput: 1n }, NOW);
  assert.deepEqual(tx.signers, [owner.toBase58()]);
  const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
  const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
  const CB = "ComputeBudget111111111111111111111111111111";
  // yes, no, collateral, DAO fee, creator fee accounts; swap; close the empty NO account.
  assert.deepEqual(programs(tx.messageBytes), [CB, ATA, ATA, ATA, ATA, ATA, PM_AMM_PROGRAM_ID.toBase58(), TOKEN]);
  assert.deepEqual(decodeWire(tx.unsignedWire).messageBytes, tx.messageBytes);
});

test("a trader with every account, trading as the creator, gets only the swap", async () => {
  const conn = fakeConnection({ getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map(() => ({})), getLatestBlockhash: blockhash });
  const tx = await buildTrade(conn, account({ authority: owner } as Partial<MarketAccount>), { owner, market, side: "no", mode: "sell", amountIn: 1_000_000n, minOutput: 0n }, NOW);
  assert.equal(programs(tx.messageBytes).filter((p) => p === PM_AMM_PROGRAM_ID.toBase58()).length, 1);
  assert.equal(programs(tx.messageBytes).length, 2, "compute budget + swap");
});

test("no trading once closed or resolved", async () => {
  const conn = fakeConnection({});
  await assert.rejects(buildTrade(conn, account(), { owner, market, side: "yes", mode: "buy", amountIn: 1n, minOutput: 0n }, NOW + 3600), /trading has closed/);
  await assert.rejects(buildTrade(conn, account({ resolved: true, winningSide: 1 } as Partial<MarketAccount>), { owner, market, side: "yes", mode: "buy", amountIn: 1n, minOutput: 0n }, NOW), /resolved/);
  await assert.rejects(quoteTrade(conn, account(), { owner, market, side: "yes", mode: "buy", amountIn: 1n }, NOW + 7200), /trading has closed/);
});

test("a quote falls back to the estimate when the swap cannot be simulated", async () => {
  const conn = fakeConnection({ getMultipleAccountsInfo: async () => { throw new Error("offline"); } });
  const q = await quoteTrade(conn, account(), { owner, market, side: "yes", mode: "buy", amountIn: 5_000_000n }, NOW);
  assert.equal(q.method, "estimate");
  assert.equal(q.expectedOut, estimateTrade(account(), "yes", "buy", 5_000_000n, NOW));
  // The made-up reserves here are not on pm-AMM's curve, so only the path is checked, not the number.
  assert.ok(q.expectedOut > 0n);
});

test("redeem: winnings after resolution, pairs before it, nothing otherwise", async () => {
  const conn = fakeConnection({ getLatestBlockhash: blockhash, getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map(() => ({})) });
  const won = await buildRedeem(conn, account({ resolved: true, winningSide: 2 } as Partial<MarketAccount>), owner, market, { yes: 3n, no: 7n });
  assert.deepEqual([won.action, won.amount], ["claim_winnings", 7n]);
  const pairs = await buildRedeem(conn, account(), owner, market, { yes: 3n, no: 7n });
  assert.deepEqual([pairs.action, pairs.amount], ["redeem_pairs", 3n]);
  await assert.rejects(buildRedeem(conn, account({ resolved: true, winningSide: 1 } as Partial<MarketAccount>), owner, market, { yes: 0n, no: 7n }), /no winning shares/);
  assert.ok(ata(PROTOCOL_DAO, mint));
});

test("a claim recreates a share account the buy closed (claim_winnings closes both itself)", async () => {
  // The YES account exists; the NO account was closed after a YES buy.
  const conn = fakeConnection({ getLatestBlockhash: blockhash, getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map((_, i) => (i === 0 ? {} : null)) });
  const tx = await buildRedeem(conn, account({ resolved: true, winningSide: 1 } as Partial<MarketAccount>), owner, market, { yes: 5n, no: 0n });
  const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
  const CB = "ComputeBudget111111111111111111111111111111";
  // compute budget, collateral account, NO account, claim.
  assert.deepEqual(programs(tx.messageBytes), [CB, ATA, ATA, PM_AMM_PROGRAM_ID.toBase58()]);
});
