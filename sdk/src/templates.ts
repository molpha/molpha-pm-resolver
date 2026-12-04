/**
 * Time-pinned source templates, and the check that a stored source is one of them.
 *
 * The resolver program cannot parse a source: it only checks `keccak(preimage) == source_id`, and
 * `resolve` accepts any round at or after `observe_after`. A source that reads a live value (no time
 * window) would let a cranker pay for rounds until one lands on the side it wants. Every template
 * here reads one closed, fixed data point in exact mode, with the time window inside the source
 * document, so the window is part of the source id and every round signs the same value.
 *
 * `recognizeSource` rebuilds the source from the parameters it reads out of the preimage and
 * compares bytes, so any edit (a removed or widened window, an extra field) is not recognised.
 */
import { defineSource, parseCanonicalSource, sx, type ParsedSource } from "@molpha/sdk";
import type { BindingView } from "./programs.js";

/** Hyperliquid candle intervals and their length. 1m candles stop being served after ~3.5 days. */
export const HL_INTERVAL_MS = { "1m": 60_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type HlInterval = keyof typeof HL_INTERVAL_MS;

const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
/** A Hyperliquid perp name: letters and digits (`SOL`, `kPEPE`). Spot pairs (`@107`, `PURR/USDC`) are not taken. */
const HL_COIN = /^[A-Za-z0-9]{1,20}$/;

/**
 * The close of one Hyperliquid candle, int256 with 4 decimals. Nodes refuse to sign (the `$ts`
 * assert) until the candle has closed, and refuse an answer that is not exactly that candle.
 */
export function hlCandleClose(coin: string, interval: HlInterval, startMs: number): ParsedSource {
  const len = HL_INTERVAL_MS[interval];
  if (!len) throw new Error(`interval must be one of ${Object.keys(HL_INTERVAL_MS).join(", ")}`);
  if (!HL_COIN.test(coin)) throw new Error(`coin ${JSON.stringify(coin)} is not a Hyperliquid perp name`);
  if (!Number.isSafeInteger(startMs) || startMs <= 0) throw new Error(`candle start ${startMs} is not a unix time in ms`);
  if (startMs % len !== 0) throw new Error(`candle start ${startMs} is not on the ${interval} grid`);
  const body = JSON.stringify({ type: "candleSnapshot", req: { coin, interval, startTime: startMs, endTime: startMs + len - 1 } });
  return defineSource({
    inputs: {
      r: sx.httpInput({
        url: HL_INFO_URL,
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

/** Template ids, versioned: a change to what a template builds is a new id. */
export const HL_CANDLE_CLOSE = "hl.candle.close@1";
export type TemplateId = typeof HL_CANDLE_CLOSE;

export interface HlCandleCloseParams {
  coin: string;
  interval: HlInterval;
  candleStartMs: number;
}

export interface TemplateMatch {
  template: TemplateId;
  params: HlCandleCloseParams;
  /** When the data point is fixed: the candle's close, unix seconds. */
  closesAt: number;
  /** The value's decimals (the threshold and the signed value use them). */
  decimals: number;
}

export interface TemplateInfo {
  id: TemplateId;
  title: string;
  description: string;
  value: { type: "int256"; decimals: number };
  params: { name: string; description: string }[];
}

/** What each template reads, for agents and docs. */
export const TEMPLATES: readonly TemplateInfo[] = [
  {
    id: HL_CANDLE_CLOSE,
    title: "Hyperliquid candle close",
    description:
      "The close price of one Hyperliquid perp candle, fixed by the candle's start time. Nodes sign only after the candle has closed, and only that candle.",
    value: { type: "int256", decimals: 4 },
    params: [
      { name: "coin", description: "Hyperliquid perp name, e.g. SOL, BTC, ETH." },
      { name: "interval", description: "Candle length: 1h, 4h or 1d for new markets (1m and 15m candles expire from Hyperliquid's API within days)." },
      { name: "candleStartMs", description: "Candle start, unix ms, on the interval grid. The market closes when the candle does." },
    ],
  },
];

const isInterval = (v: unknown): v is HlInterval => typeof v === "string" && Object.hasOwn(HL_INTERVAL_MS, v);

/** The template a stored preimage was built from, or null when it is not byte-identical to one. */
export function recognizeSource(preimage: Uint8Array): TemplateMatch | null {
  let src: ParsedSource;
  try {
    src = parseCanonicalSource(preimage);
  } catch {
    return null;
  }
  const doc = src.doc as unknown as { inputs?: Record<string, { read?: { body?: { text?: unknown } } }> };
  const text = doc.inputs?.r?.read?.body?.text;
  if (typeof text !== "string") return null;
  let req: { coin?: unknown; interval?: unknown; startTime?: unknown };
  try {
    req = (JSON.parse(text) as { req?: typeof req }).req ?? {};
  } catch {
    return null;
  }
  if (typeof req.coin !== "string" || !isInterval(req.interval) || typeof req.startTime !== "number") return null;
  let rebuilt: ParsedSource;
  try {
    rebuilt = hlCandleClose(req.coin, req.interval, req.startTime);
  } catch {
    return null;
  }
  if (!sameBytes(rebuilt.bytes, preimage)) return null;
  return {
    template: HL_CANDLE_CLOSE,
    params: { coin: req.coin, interval: req.interval, candleStartMs: req.startTime },
    closesAt: (req.startTime + HL_INTERVAL_MS[req.interval]) / 1000,
    decimals: 4,
  };
}

export interface MarketCheck {
  /** Null when the source is not a known template: nothing pins it to a time. */
  match: TemplateMatch | null;
  /**
   * True when the source is a known template and the binding agrees with it: trading stops by the
   * time the data point is fixed, and the value kind and void values are the template's.
   */
  pinned: boolean;
  /** Why `pinned` is false, in words an agent can relay. */
  issues: string[];
}

/** Whether a market's binding settles on a fixed, time-pinned data point. Reads nothing. */
export function checkBinding(b: Pick<BindingView, "preimage" | "endTs" | "valueKind" | "voidValues">): MarketCheck {
  const match = recognizeSource(b.preimage);
  if (!match) {
    return { match, pinned: false, issues: ["the source is not built from a known template, so nothing shows it is pinned to a time"] };
  }
  const issues: string[] = [];
  if (b.endTs > match.closesAt) {
    issues.push(`trading closes at ${b.endTs}, after the data point is fixed at ${match.closesAt}: the outcome is known while trading is open`);
  }
  if (b.valueKind !== "int256") issues.push(`the binding reads the value as ${b.valueKind}, the template signs int256`);
  if (b.voidValues.length > 0) issues.push("the binding has void values the template never signs");
  return { match, pinned: issues.length === 0, issues };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
