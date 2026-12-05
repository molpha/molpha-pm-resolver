/**
 * A market spec from template parameters only. This is the path for agents and apps: there is no
 * way to pass a source, so every market it builds is pinned to a time (`templates.ts`). Every rule
 * the program or pm-AMM would enforce is checked here first, with a message a caller can act on.
 */
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal } from "@molpha/sdk";
import type { MarketSpec } from "./market.js";
import type { RuleOp } from "./programs.js";
import { HL_INTERVAL_MS, hlCandleClose, type HlInterval } from "./templates.js";

/** Margin over pm-AMM's `end_ts > now + 300` for the time between building and landing. */
export const MIN_LEAD_SECS = 600;
/** Furthest close a template market may have. Hyperliquid keeps ~5000 candles, so 1h holds ~200 days. */
export const MAX_HORIZON_SECS = 30 * 86_400;
/** Intervals new markets take: 1m and 15m candles expire from Hyperliquid's API within days. */
export const MARKET_INTERVALS = ["1h", "4h", "1d"] as const satisfies readonly HlInterval[];
export type MarketInterval = (typeof MARKET_INTERVALS)[number];
/** The program's floor (`MIN_SIGNATURES_FLOOR`). */
export const MIN_SIGNATURES_FLOOR = 2;
export const DEFAULT_MIN_SIGNATURES = 3;
export const RULE_OPS = ["gt", "gte", "lt", "lte", "eq"] as const satisfies readonly RuleOp[];

export const RULE_LABEL: Record<RuleOp, string> = { gt: "above", gte: "at or above", lt: "below", lte: "at or below", eq: "exactly" };
export const RULE_SYMBOL: Record<RuleOp, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" };

export interface TemplateMarketInput {
  coin: string;
  interval: MarketInterval;
  /** The candle, by its start (unix ms) or its close (unix s). Exactly one. */
  candleStartMs?: number;
  closesAt?: number;
  op: RuleOp;
  /** Decimal string, at most 4 decimals. */
  threshold: string;
  minSignatures?: number;
  /** Required by the program; may settle either side from `observe_after + 1 day` if no one resolves. */
  fallbackResolver: web3.PublicKey;
  name?: string;
  /** Initial YES price, basis points, 100..9900. Default 5000. */
  initialPriceBps?: number;
  collateralMint: web3.PublicKey;
  /** Default: random u64. */
  marketId?: bigint;
}

export function defaultMarketName(i: Pick<TemplateMarketInput, "coin" | "interval" | "op" | "threshold">): string {
  return `${i.coin} ${i.interval} close ${RULE_LABEL[i.op]} ${i.threshold}?`.slice(0, 64);
}

export function randomMarketId(): bigint {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigUint64(0, true);
}

/** The first candle start whose close is at least `MIN_LEAD_SECS` + 5 min from now. */
/** Start (ms) of the latest candle of `interval` that has closed by `nowMs`. */
export function lastClosedCandleStart(interval: MarketInterval, nowMs = Date.now()): number {
  const len = HL_INTERVAL_MS[interval];
  return Math.floor(nowMs / len) * len - len;
}

export function nextCandleStart(interval: MarketInterval, nowMs = Date.now()): number {
  const len = HL_INTERVAL_MS[interval];
  let start = Math.floor(nowMs / len) * len;
  while (start + len < nowMs + (MIN_LEAD_SECS + 300) * 1000) start += len;
  return start;
}

/** The candle start for `closesAt` (unix s) or `candleStartMs`; throws when neither or both. */
export function candleStartOf(i: Pick<TemplateMarketInput, "interval" | "candleStartMs" | "closesAt">): number {
  const len = HL_INTERVAL_MS[i.interval];
  if ((i.candleStartMs == null) === (i.closesAt == null)) throw new Error("give the candle by candleStartMs or closesAt, one of them");
  const start = i.candleStartMs ?? i.closesAt! * 1000 - len;
  if (!Number.isSafeInteger(start) || start % len !== 0) {
    throw new Error(`a ${i.interval} candle starts and closes on the ${i.interval} grid (UTC); ${i.closesAt != null ? `closesAt ${i.closesAt}` : `candleStartMs ${start}`} is not on it`);
  }
  return start;
}

/** Validate template parameters and build the spec; throws a message the caller can act on. */
export function templateMarketSpec(i: TemplateMarketInput, nowSecs: number): MarketSpec {
  if (!(MARKET_INTERVALS as readonly string[]).includes(i.interval)) {
    throw new Error(`interval must be one of ${MARKET_INTERVALS.join(", ")}`);
  }
  if (!(RULE_OPS as readonly string[]).includes(i.op)) throw new Error(`op must be one of ${RULE_OPS.join(", ")}`);
  const start = candleStartOf(i);
  const endTs = (start + HL_INTERVAL_MS[i.interval]) / 1000;
  if (endTs < nowSecs + MIN_LEAD_SECS) {
    throw new Error(`that candle closes at ${iso(endTs)}: pick one closing at least ${MIN_LEAD_SECS / 60} minutes from now`);
  }
  if (endTs > nowSecs + MAX_HORIZON_SECS) {
    throw new Error(`that candle closes at ${iso(endTs)}: markets close within ${MAX_HORIZON_SECS / 86_400} days`);
  }
  const threshold = i.threshold.trim();
  if (!/^-?\d+(\.\d{1,4})?$/.test(threshold)) throw new Error("threshold: a decimal number with at most 4 decimals");
  const minSignatures = i.minSignatures ?? DEFAULT_MIN_SIGNATURES;
  if (!Number.isInteger(minSignatures) || minSignatures < MIN_SIGNATURES_FLOOR || minSignatures > 64) {
    throw new Error(`minSignatures: ${MIN_SIGNATURES_FLOOR} to 64`);
  }
  if (i.fallbackResolver.equals(web3.PublicKey.default)) throw new Error("a fallback resolver is required");
  const name = (i.name?.trim() || defaultMarketName({ ...i, threshold })).trim();
  if (new TextEncoder().encode(name).length > 64) throw new Error("name: 64 bytes at most");
  const initialPriceBps = i.initialPriceBps ?? 5000;
  if (!Number.isInteger(initialPriceBps) || initialPriceBps < 100 || initialPriceBps > 9900) {
    throw new Error("initial YES price: 100 to 9900 basis points (1% to 99%)");
  }
  return {
    marketId: i.marketId ?? randomMarketId(),
    endTs,
    source: hlCandleClose(i.coin, i.interval, start),
    ruleOp: i.op,
    threshold: encodeInt256Decimal(threshold, 4),
    minSignatures,
    fallbackResolver: i.fallbackResolver,
    name,
    initialPriceBps,
    collateralMint: i.collateralMint,
  };
}

const iso = (secs: number) => new Date(secs * 1000).toISOString();
