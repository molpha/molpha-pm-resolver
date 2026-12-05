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

export interface PinCheck {
  pinned: boolean;
  /** Why the market is not shown as pinned (empty when pinned). */
  issues: string[];
}

/**
 * Whether a binding's stored source is exactly an `hlCandleClose` source (re-derived byte for byte
 * from the coin, interval and start it names) and the market fits it. Mirrors `checkBinding` in
 * `@molpha/pm-markets`: a market created outside this app can bind any source, and only a re-derived
 * template shows the value is fixed to one point in time.
 */
export function checkPinned(b: { preimage: Uint8Array; endTs: number; valueKind: string; voidValues: Uint8Array[] }): PinCheck {
  let closesAt: number | null = null;
  try {
    const text = new TextDecoder().decode(b.preimage);
    const doc = JSON.parse(text) as { inputs?: { r?: { read?: { body?: { text?: string } } } } };
    const req = (JSON.parse(doc.inputs?.r?.read?.body?.text ?? "") as { req?: { coin?: unknown; interval?: unknown; startTime?: unknown } }).req;
    const interval = req?.interval as HlInterval;
    if (typeof req?.coin === "string" && interval in HL_INTERVAL_MS && typeof req.startTime === "number") {
      const again = hlCandleClose(req.coin, interval, req.startTime);
      if (again.bytes.length === b.preimage.length && again.bytes.every((x, i) => x === b.preimage[i])) {
        closesAt = (req.startTime + HL_INTERVAL_MS[interval]) / 1000;
      }
    }
  } catch {
    // not JSON, or not this template: unvetted
  }
  if (closesAt === null) return { pinned: false, issues: ["The source is not a known template, so nothing shows it reads one fixed point in time."] };
  const issues: string[] = [];
  if (b.endTs > closesAt) issues.push("Trading closes after the candle does: the outcome is known while trading is open.");
  if (b.valueKind !== "int256") issues.push(`The binding reads the value as ${b.valueKind}; the template signs int256.`);
  if (b.voidValues.length > 0) issues.push("The binding has void values the template never signs.");
  return { pinned: issues.length === 0, issues };
}
