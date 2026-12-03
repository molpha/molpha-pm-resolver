/**
 * Time-pinned sources for markets. Each reads one closed, fixed data point in exact mode, so every
 * round of it signs the same value and a cranker cannot shop for a side (README "Trust assumptions").
 */
import { defineSource, sx, type ParsedSource } from "@molpha/sdk";

/** Hyperliquid candle intervals and their length. 1m candles stop being served after ~3.5 days. */
export const HL_INTERVAL_MS = { "1m": 60_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type HlInterval = keyof typeof HL_INTERVAL_MS;

/**
 * The close of one Hyperliquid candle, int256 with 4 decimals. Nodes refuse to sign (the `$ts`
 * assert) until the candle has closed, and refuse an answer that is not exactly that candle.
 */
export function hlCandleClose(coin: string, interval: HlInterval, startMs: number): ParsedSource {
  const len = HL_INTERVAL_MS[interval];
  if (startMs % len !== 0) throw new Error(`candle start ${startMs} is not on the ${interval} grid`);
  const body = JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: startMs, endTime: startMs + len - 1 } });
  return defineSource({
    inputs: {
      r: sx.httpInput({
        url: "https://api.hyperliquid.xyz/info",
        method: "POST",
        body: { contentType: "application/json", text: body },
        decode: sx.jsonDecode({ n: "$.length()", coin: "$[0].s", interval: "$[0].i", close: "$[0].c" }),
      }),
    },
    assert: [
      sx.eq(sx.ref("r.n"), sx.cst("1")),
      sx.eq(sx.ref("r.coin"), sx.strLit(coin)),
      sx.eq(sx.ref("r.interval"), sx.strLit(interval)),
      sx.gte(sx.ref("$ts"), sx.cst(String((startMs + len) / 1000))),
    ],
    transform: sx.rescale(sx.num(sx.ref("r.close")), { scale: 4 }),
    output: { type: "int256", decimals: 4 },
  });
}
