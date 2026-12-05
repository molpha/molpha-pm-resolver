/**
 * The market template's rules with no Solana or SDK imports, so server routes can use them.
 * `/api/compose` runs on Node, where `@anchor-lang/core` is an external package; loading it there
 * pulls `@solana/web3.js` → `rpc-websockets` → `require("uuid")` (ESM-only), which Vercel's runtime refuses.
 */

/** Hyperliquid candle intervals and their length. 1m candles stop being served after ~3.5 days. */
export const HL_INTERVAL_MS = { "1m": 60_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type HlInterval = keyof typeof HL_INTERVAL_MS;

/** Margin over pm-AMM's `end_ts > now + 300` for the time between building and landing. */
export const MIN_LEAD_SECS = 600;
/** 1m and 15m candles expire from Hyperliquid's API within days; markets use 1h or longer. */
export const MARKET_INTERVALS = ["1h", "4h", "1d"] as const satisfies readonly HlInterval[];

/** The candle's close in unix seconds; throws a user-facing message if it is off the grid or too soon. */
export function checkCandle(interval: HlInterval, candleStartMs: number, nowSecs: number): number {
  const len = HL_INTERVAL_MS[interval];
  if (candleStartMs % len !== 0) throw new Error(`The candle must start on the ${interval} grid.`);
  const endTs = (candleStartMs + len) / 1000;
  if (endTs < nowSecs + MIN_LEAD_SECS) {
    throw new Error(`That candle closes too soon: pick one closing at least ${MIN_LEAD_SECS / 60} minutes from now.`);
  }
  return endTs;
}

/** Throws unless the threshold is a decimal with at most 4 decimals (the template's int256 scale). */
export function checkThreshold(threshold: string): void {
  if (!/^-?\d+(\.\d{1,4})?$/.test(threshold.trim())) throw new Error("Threshold: a number with at most 4 decimals.");
}
