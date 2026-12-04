/**
 * Trading and redeeming a resolver market on pm-AMM, as unsigned v0 transactions. Same account
 * handling as pm-AMM's app: missing token accounts are created in the same transaction, the swap fee
 * accounts (DAO and creator) are created when missing, and a token account the trade created but
 * left empty is closed again.
 */
import { web3 } from "@anchor-lang/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { PROTOCOL_DAO, SWAP_FEE_BPS, type MarketAccount, type SwapDirection } from "./pm-amm.js";
import { estimateSwapOutput, i80f48ToNumber } from "@pm-amm/sdk/math";
import { pmAmmClient } from "./read.js";
import { computeBudget } from "./resolve.js";
import { compileV0, type UnsignedTransaction } from "./tx.js";

export type Side = "yes" | "no";
export type TradeMode = "buy" | "sell";
/**
 * pm-AMM's swap math is heavy (a fresh devnet market's swap ran out of 400k after the account set-up), so
 * trades and redeems ask for the per-transaction maximum, as the pm-AMM app does. Only units used are charged.
 */
export const TRADE_CU_LIMIT = 1_400_000;

export interface TradeParams {
  owner: web3.PublicKey;
  market: web3.PublicKey;
  side: Side;
  mode: TradeMode;
  /** Atomic units of what is spent: collateral on a buy, YES/NO shares on a sell. */
  amountIn: bigint;
  /** Atomic units of what is received; the swap fails below it. */
  minOutput: bigint;
}

export const swapDirection = (mode: TradeMode, side: Side): SwapDirection =>
  mode === "buy" ? (side === "yes" ? "usdcToYes" : "usdcToNo") : side === "yes" ? "yesToUsdc" : "noToUsdc";

/** The swap with every account it needs, and the account the trade pays out to. */
async function tradeInstructions(connection: web3.Connection, m: MarketAccount, p: TradeParams) {
  const client = pmAmmClient(connection, m.collateralMint);
  const userCollateral = getAssociatedTokenAddressSync(m.collateralMint, p.owner, true);
  const userYes = getAssociatedTokenAddressSync(m.yesMint, p.owner, true);
  const userNo = getAssociatedTokenAddressSync(m.noMint, p.owner, true);
  const daoAta = getAssociatedTokenAddressSync(m.collateralMint, PROTOCOL_DAO, true);
  const creatorAta = getAssociatedTokenAddressSync(m.collateralMint, m.authority, true);
  const needCreator = !m.authority.equals(p.owner);
  const wanted: [web3.PublicKey, web3.PublicKey, web3.PublicKey][] = [
    [userYes, p.owner, m.yesMint],
    [userNo, p.owner, m.noMint],
    [userCollateral, p.owner, m.collateralMint],
    [daoAta, PROTOCOL_DAO, m.collateralMint],
    ...(needCreator ? ([[creatorAta, m.authority, m.collateralMint]] as [web3.PublicKey, web3.PublicKey, web3.PublicKey][]) : []),
  ];
  const infos = await connection.getMultipleAccountsInfo(wanted.map((w) => w[0]), "confirmed");
  const pre: web3.TransactionInstruction[] = [];
  const created: web3.PublicKey[] = [];
  wanted.forEach(([ata, owner, mint], i) => {
    if (infos[i]) return;
    pre.push(createAssociatedTokenAccountIdempotentInstruction(p.owner, ata, owner, mint));
    created.push(ata);
  });
  const swap = await client.ix.swap({
    signer: p.owner,
    market: p.market,
    direction: swapDirection(p.mode, p.side),
    amountIn: p.amountIn,
    minOutput: p.minOutput,
    creatorAuthority: m.authority,
    collateralMint: m.collateralMint,
  });
  // The other side's account stays empty on a buy, and is new: close it and get its rent back.
  const unused = p.side === "yes" ? userNo : userYes;
  const post = created.some((a) => a.equals(unused)) ? [createCloseAccountInstruction(unused, p.owner, p.owner)] : [];
  const output = p.mode === "buy" ? (p.side === "yes" ? userYes : userNo) : userCollateral;
  return { instructions: [...computeBudget(TRADE_CU_LIMIT, 0), ...pre, swap, ...post], output };
}

function assertTradable(m: MarketAccount, nowSecs: number) {
  if (m.resolved) throw Object.assign(new Error("the market is resolved: redeem instead of trading"), { code: "market_closed" });
  if (nowSecs >= Number(m.endTs.toString())) throw Object.assign(new Error("trading has closed for this market"), { code: "market_closed" });
}

export interface TradeQuote {
  /** Expected atomic output. */
  expectedOut: bigint;
  /** `simulation`: the swap was simulated for this wallet; `estimate`: pm-AMM's client-side math. */
  method: "simulation" | "estimate";
  feeBps: number;
}

/** Expected output: a simulation of this wallet's swap when it can run, else pm-AMM's estimate. */
export async function quoteTrade(connection: web3.Connection, m: MarketAccount, p: Omit<TradeParams, "minOutput">, nowSecs = Math.floor(Date.now() / 1000)): Promise<TradeQuote> {
  assertTradable(m, nowSecs);
  try {
    const { instructions, output } = await tradeInstructions(connection, m, { ...p, minOutput: 0n });
    const { blockhash } = await connection.getLatestBlockhash("confirmed");
    const msg = new web3.TransactionMessage({ payerKey: p.owner, recentBlockhash: blockhash, instructions }).compileToV0Message();
    const sim = await connection.simulateTransaction(new web3.VersionedTransaction(msg), {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [output.toBase58()] },
    });
    const post = sim.value.accounts?.[0];
    if (!sim.value.err && post?.data?.[0]) {
      const after = Buffer.from(post.data[0], "base64").readBigUInt64LE(64);
      const beforeInfo = await connection.getAccountInfo(output, "confirmed");
      const before = beforeInfo && beforeInfo.data.length >= 72 ? beforeInfo.data.readBigUInt64LE(64) : 0n;
      return { expectedOut: after - before, method: "simulation", feeBps: SWAP_FEE_BPS };
    }
  } catch {
    // fall through to the estimate
  }
  return { expectedOut: estimateTrade(m, p.side, p.mode, p.amountIn, nowSecs), method: "estimate", feeBps: SWAP_FEE_BPS };
}

/** pm-AMM's float64 estimate, with the 2% fee taken where the program takes it. */
export function estimateTrade(m: MarketAccount, side: Side, mode: TradeMode, amountIn: bigint, nowSecs: number): bigint {
  const endTs = Number(m.endTs.toString());
  const lEff = i80f48ToNumber(m.lZero as never) * Math.sqrt(Math.max(endTs - nowSecs, 1));
  const x = i80f48ToNumber(m.reserveYes as never);
  const y = i80f48ToNumber(m.reserveNo as never);
  if (lEff <= 0) return 0n;
  const net = 10_000 - SWAP_FEE_BPS;
  const amount = Number(amountIn);
  if (mode === "sell") {
    const est = estimateSwapOutput(x, y, lEff, amount, side === "yes" ? "no" : "yes");
    return BigInt(Math.max(0, Math.floor((est.output * net) / 10_000)));
  }
  const est = estimateSwapOutput(x, y, lEff, Math.floor((amount * net) / 10_000), side);
  return BigInt(Math.max(0, Math.floor(est.output)));
}

/** The swap as an unsigned v0 transaction for the owner to sign. */
export async function buildTrade(connection: web3.Connection, m: MarketAccount, p: TradeParams, nowSecs = Math.floor(Date.now() / 1000)): Promise<UnsignedTransaction> {
  assertTradable(m, nowSecs);
  if (p.amountIn <= 0n) throw new Error("amount must be more than 0");
  const { instructions } = await tradeInstructions(connection, m, p);
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  return compileV0(p.owner, blockhash, instructions);
}

export interface RedeemPlan {
  action: "claim_winnings" | "redeem_pairs";
  /** Atomic amount redeemed: winning shares, or YES+NO pairs. */
  amount: bigint;
}

/**
 * After resolution: claim the winning side for collateral. Before it: burn matched YES+NO pairs for
 * collateral. Throws when there is nothing to redeem.
 */
export async function buildRedeem(
  connection: web3.Connection,
  m: MarketAccount,
  owner: web3.PublicKey,
  market: web3.PublicKey,
  balances: { yes: bigint; no: bigint },
): Promise<UnsignedTransaction & RedeemPlan> {
  const client = pmAmmClient(connection, m.collateralMint);
  const userCollateral = getAssociatedTokenAddressSync(m.collateralMint, owner, true);
  const userYes = getAssociatedTokenAddressSync(m.yesMint, owner, true);
  const userNo = getAssociatedTokenAddressSync(m.noMint, owner, true);
  const pre = [createAssociatedTokenAccountIdempotentInstruction(owner, userCollateral, owner, m.collateralMint)];
  // claim_winnings takes both share accounts, and a buy closes the side it left empty: recreate a
  // missing one. claim_winnings closes both share accounts itself, returning the rent.
  const [yesInfo, noInfo] = await connection.getMultipleAccountsInfo([userYes, userNo], "confirmed");
  for (const [info, ata, mint] of [[yesInfo, userYes, m.yesMint], [noInfo, userNo, m.noMint]] as const) {
    if (!info) pre.push(createAssociatedTokenAccountIdempotentInstruction(owner, ata, owner, mint));
  }
  let plan: RedeemPlan;
  let ix: web3.TransactionInstruction;
  if (m.resolved) {
    const winning = m.winningSide === 1 ? balances.yes : balances.no;
    if (winning <= 0n) throw Object.assign(new Error("this wallet holds no winning shares"), { code: "nothing_to_redeem" });
    plan = { action: "claim_winnings", amount: winning };
    ix = await client.ix.claimWinnings({ signer: owner, market, amount: winning, collateralMint: m.collateralMint });
  } else {
    const pairs = balances.yes < balances.no ? balances.yes : balances.no;
    if (pairs <= 0n) throw Object.assign(new Error("the market is not resolved and this wallet holds no YES+NO pairs"), { code: "nothing_to_redeem" });
    plan = { action: "redeem_pairs", amount: pairs };
    ix = await client.ix.redeemPair({ signer: owner, market, amount: pairs, collateralMint: m.collateralMint });
  }
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  return { ...compileV0(owner, blockhash, [...computeBudget(TRADE_CU_LIMIT, 0), ...pre, ix]), ...plan };
}
