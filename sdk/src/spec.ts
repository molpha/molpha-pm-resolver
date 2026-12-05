/**
 * A market spec from template parameters only. This is the path for agents and apps: there is no
 * way to pass a source, so every market it builds is pinned to a time (`templates.ts`). Every rule
 * the program or pm-AMM would enforce is checked here first, with a message a caller can act on.
 */
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal } from "@molpha/sdk";
import { MIN_SETTLE_SECS, type MarketSpec } from "./market.js";
import type { RuleOp } from "./programs.js";
import { buildSource } from "./catalog/build.js";
import {
  checkOpenable,
  checkThreshold,
  describeParams,
  HL_CANDLE_CLOSE,
  HL_OPEN_INTEREST,
  HL_INTERVAL_MS,
  MARKET_INTERVALS,
  maxHorizonSecs,
  MIN_LEAD_SECS,
  normalizeParams,
  templateInfo,
  type TemplateParams,
} from "./catalog/rules.js";

/** Furthest close an HL candle market may have. Hyperliquid keeps ~5000 candles, so 1h holds ~200 days. */
export const MAX_HORIZON_SECS = maxHorizonSecs(HL_CANDLE_CLOSE);
export type MarketInterval = (typeof MARKET_INTERVALS)[number];
/** The program's floor (`MIN_SIGNATURES_FLOOR`). */
export const MIN_SIGNATURES_FLOOR = 2;
export const DEFAULT_MIN_SIGNATURES = 3;
export const RULE_OPS = ["gt", "gte", "lt", "lte", "eq"] as const satisfies readonly RuleOp[];

export const RULE_LABEL: Record<RuleOp, string> = { gt: "above", gte: "at or above", lt: "below", lte: "at or below", eq: "exactly" };
export const RULE_SYMBOL: Record<RuleOp, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" };

/** The market's terms, whatever it reads. */
export interface MarketTerms {
  op: RuleOp;
  /** Decimal string, at most the template's decimals. */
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

/** A Hyperliquid candle market, the candle by its start (unix ms) or its close (unix s), exactly one. */
export interface HlCandleMarketInput extends MarketTerms {
  coin: string;
  interval: MarketInterval;
  candleStartMs?: number;
  closesAt?: number;
}

/** A market on any template's data point. */
export interface ParamsMarketInput extends MarketTerms {
  params: TemplateParams;
}

export type TemplateMarketInput = HlCandleMarketInput | ParamsMarketInput;

export function defaultMarketName(i: Pick<HlCandleMarketInput, "coin" | "interval" | "op" | "threshold">): string {
  return `${i.coin} ${i.interval} close ${RULE_LABEL[i.op]} ${i.threshold}?`.slice(0, 64);
}


/** `desc` + `tail` in at most 64 bytes (pm-AMM's name): the description is shortened, never the rule or threshold. */
function fitName(desc: string, tail: string): string {
  const bytes = (x: string) => new TextEncoder().encode(x).length;
  if (bytes(desc + tail) <= 64) return desc + tail;
  while (desc && bytes(`${desc}…${tail}`) > 64) desc = desc.slice(0, -1);
  return `${desc.trimEnd()}…${tail}`;
}

/** The name's description and rule; a live template puts its hour after the threshold. */
function nameParts(p: TemplateParams, op: RuleOp, threshold: string): [string, string] {
  if (p.template === HL_OPEN_INTEREST) return [`${p.coin} open interest`, ` ${RULE_LABEL[op]} ${threshold} at ${p.hour.replace("T", " ")}:00 UTC?`];
  return [describeParams(p), ` ${RULE_LABEL[op]} ${threshold}?`];
}

/** "CPI YoY, Nov 2026 above 2.8?" and the like, within the program's 64 bytes. */
export function defaultNameFor(p: TemplateParams, op: RuleOp, threshold: string): string {
  if (p.template === HL_CANDLE_CLOSE) return defaultMarketName({ coin: p.coin, interval: p.interval as MarketInterval, op, threshold });
  return fitName(...nameParts(p, op, threshold));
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
export function candleStartOf(i: Pick<HlCandleMarketInput, "interval" | "candleStartMs" | "closesAt">): number {
  const len = HL_INTERVAL_MS[i.interval];
  if ((i.candleStartMs == null) === (i.closesAt == null)) throw new Error("give the candle by candleStartMs or closesAt, one of them");
  const start = i.candleStartMs ?? i.closesAt! * 1000 - len;
  if (!Number.isSafeInteger(start) || start % len !== 0) {
    throw new Error(`a ${i.interval} candle starts and closes on the ${i.interval} grid (UTC); ${i.closesAt != null ? `closesAt ${i.closesAt}` : `candleStartMs ${start}`} is not on it`);
  }
  return start;
}

/** The template parameters of an input: HL candle fields become `hl.candle.close@1` parameters. */
export function inputParams(i: TemplateMarketInput): TemplateParams {
  if ("params" in i) return normalizeParams(i.params as unknown as Record<string, unknown>);
  if (!(MARKET_INTERVALS as readonly string[]).includes(i.interval)) {
    throw new Error(`interval must be one of ${MARKET_INTERVALS.join(", ")}`);
  }
  return normalizeParams({ template: HL_CANDLE_CLOSE, coin: i.coin, interval: i.interval, candleStartMs: candleStartOf(i) });
}

/** Validate template parameters and build the spec; throws a message the caller can act on. */
export function templateMarketSpec(i: TemplateMarketInput, nowSecs: number): MarketSpec {
  const params = inputParams(i);
  if (!(RULE_OPS as readonly string[]).includes(i.op)) throw new Error(`op must be one of ${RULE_OPS.join(", ")}`);
  const times = checkOpenable(params, nowSecs);
  const threshold = checkThreshold(params.template, i.threshold);
  const minSignatures = i.minSignatures ?? DEFAULT_MIN_SIGNATURES;
  if (!Number.isInteger(minSignatures) || minSignatures < MIN_SIGNATURES_FLOOR || minSignatures > 64) {
    throw new Error(`minSignatures: ${MIN_SIGNATURES_FLOOR} to 64`);
  }
  if (i.fallbackResolver.equals(web3.PublicKey.default)) throw new Error("a fallback resolver is required");
  const name = (i.name?.trim() || defaultNameFor(params, i.op, threshold)).trim();
  if (new TextEncoder().encode(name).length > 64) throw new Error("name: 64 bytes at most");
  const initialPriceBps = i.initialPriceBps ?? 5000;
  if (!Number.isInteger(initialPriceBps) || initialPriceBps < 100 || initialPriceBps > 9900) {
    throw new Error("initial YES price: 100 to 9900 basis points (1% to 99%)");
  }
  const endTs = times.closesAt;
  const observeAfter = Math.max(times.readyAt, endTs + MIN_SETTLE_SECS);
  return {
    marketId: i.marketId ?? randomMarketId(),
    endTs,
    observeAfter,
    // Live templates read the value at round time: only rounds in this window count.
    observeBefore: times.windowSecs ? observeAfter + times.windowSecs : 0,
    fallbackAfter: observeAfter + times.fallbackDelaySecs,
    source: buildSource(params),
    ruleOp: i.op,
    threshold: encodeInt256Decimal(threshold, templateInfoDecimals(params)),
    minSignatures,
    fallbackResolver: i.fallbackResolver,
    name,
    initialPriceBps,
    collateralMint: i.collateralMint,
  };
}

const templateInfoDecimals = (p: TemplateParams) => templateInfo(p.template).value.decimals;
