/**
 * The create flow behind `/create`: form inputs → `MarketSpec` (same rules as
 * `keeper/src/create-market.ts`), then build, simulate, sign and send one v1 transaction.
 */
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal } from "@molpha/sdk";
import { createSolanaRpc, getBase64Decoder } from "@solana/kit";
import { pmAmmProgram, createMarketV1Message, depositLiquidityInstruction, resolverProgram, type MarketSpec } from "./market";
import { RESOLVER_PROGRAM_ID, type RuleOp } from "./programs";
import { HL_INTERVAL_MS, hlCandleClose, type HlInterval } from "./sources";

/** Margin over pm-AMM's `end_ts > now + 300` for the time between building and landing. */
export const MIN_LEAD_SECS = 600;
/** 1m and 15m candles expire from Hyperliquid's API within days; markets use 1h or longer. */
export const MARKET_INTERVALS = ["1h", "4h", "1d"] as const satisfies readonly HlInterval[];

export const RULE_LABEL: Record<RuleOp, string> = {
  gt: "above",
  gte: "at or above",
  lt: "below",
  lte: "at or below",
  eq: "exactly",
};
export const RULE_SYMBOL: Record<RuleOp, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" };

export interface CreateForm {
  coin: string;
  interval: HlInterval;
  candleStartMs: number;
  op: RuleOp;
  /** Decimal string, 4 decimals at most. */
  threshold: string;
  minSignatures: number;
  fallback: string;
  name: string;
  priceBps: number;
  /** mUSDC to deposit in the same transaction; 0 for none. */
  liquidity: number;
  collateralMint: web3.PublicKey;
}

/** The first candle start whose close is at least `MIN_LEAD_SECS` + 5 min from now. */
export function nextCandleStart(interval: HlInterval, nowMs = Date.now()): number {
  const len = HL_INTERVAL_MS[interval];
  let start = Math.floor(nowMs / len) * len;
  while (start + len < nowMs + (MIN_LEAD_SECS + 300) * 1000) start += len;
  return start;
}

export function defaultName(f: Pick<CreateForm, "coin" | "interval" | "op" | "threshold">): string {
  return `${f.coin} ${f.interval} close ${RULE_LABEL[f.op]} ${f.threshold}?`.slice(0, 64);
}

export function randomMarketId(): bigint {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigUint64(0, true);
}

/** Validate the form and turn it into a spec; throws a user-facing message. */
export function buildSpec(f: CreateForm, marketId: bigint, nowSecs: number): MarketSpec {
  const len = HL_INTERVAL_MS[f.interval];
  if (f.candleStartMs % len !== 0) throw new Error(`The candle must start on the ${f.interval} grid.`);
  const endTs = (f.candleStartMs + len) / 1000;
  if (endTs < nowSecs + MIN_LEAD_SECS) {
    throw new Error(`That candle closes too soon: pick one closing at least ${MIN_LEAD_SECS / 60} minutes from now.`);
  }
  if (!/^-?\d+(\.\d{1,4})?$/.test(f.threshold.trim())) throw new Error("Threshold: a number with at most 4 decimals.");
  // The program's floor is 2 (`MIN_SIGNATURES_FLOOR`); devnet sells rounds of 3 or more.
  if (!Number.isInteger(f.minSignatures) || f.minSignatures < 2 || f.minSignatures > 64) {
    throw new Error("Minimum signatures: 2 to 64.");
  }
  if (!f.fallback.trim()) throw new Error("Connect a wallet (it becomes the fallback resolver) or enter one under Advanced.");
  let fallback: web3.PublicKey;
  try {
    fallback = new web3.PublicKey(f.fallback.trim());
  } catch {
    throw new Error("Fallback resolver: not a valid address.");
  }
  const name = f.name.trim() || defaultName(f);
  if (new TextEncoder().encode(name).length > 64) throw new Error("Question: 64 bytes at most.");
  if (f.priceBps < 100 || f.priceBps > 9900) throw new Error("Initial YES price: 1% to 99%.");
  return {
    marketId,
    endTs,
    source: hlCandleClose(f.coin, f.interval, f.candleStartMs),
    ruleOp: f.op,
    threshold: encodeInt256Decimal(f.threshold.trim(), 4),
    minSignatures: f.minSignatures,
    fallbackResolver: fallback,
    name,
    initialPriceBps: f.priceBps,
    collateralMint: f.collateralMint,
  };
}

export async function buildCreateTransaction(
  connection: web3.Connection,
  rpcUrl: string,
  creator: web3.PublicKey,
  spec: MarketSpec,
  liquidity: number,
) {
  const extra =
    liquidity > 0
      ? [
          await depositLiquidityInstruction(
            pmAmmProgram(connection),
            creator,
            spec.marketId,
            spec.collateralMint,
            BigInt(Math.round(liquidity * 1e6)),
          ),
        ]
      : [];
  const rpc = createSolanaRpc(rpcUrl);
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const built = await createMarketV1Message(resolverProgram(connection, RESOLVER_PROGRAM_ID), creator, spec, bh, extra);
  return { ...built, blockhash: bh.blockhash as string, lastValidBlockHeight: bh.lastValidBlockHeight };
}

const b64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);

/** Simulate unsigned bytes (no signature check). */
export async function simulateWire(rpcUrl: string, wire: Uint8Array) {
  const rpc = createSolanaRpc(rpcUrl);
  const sim = await rpc
    .simulateTransaction(b64(wire) as never, { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true })
    .send();
  return {
    err: sim.value.err ? JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : null,
    unitsConsumed: sim.value.unitsConsumed != null ? Number(sim.value.unitsConsumed) : null,
    logs: (sim.value.logs ?? []) as string[],
  };
}

/** Send signed v1 bytes (base64: a v1 transaction can exceed the base58 size the RPC accepts). */
export async function sendWire(rpcUrl: string, wire: Uint8Array): Promise<string> {
  const rpc = createSolanaRpc(rpcUrl);
  return rpc.sendTransaction(b64(wire) as never, { encoding: "base64", preflightCommitment: "confirmed" }).send();
}
