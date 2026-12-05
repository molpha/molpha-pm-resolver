/**
 * What the create page shows about each template: short labels, the next data point a market can
 * open on, example questions, and calendar quick replies for the agent's questions. Pure, from
 * `catalog/rules.ts`; no Solana imports.
 */
import {
  BLS_CPI_YOY,
  BLS_VALUE,
  CPI_RELEASES,
  FED_TARGET,
  FOMC_MEETINGS,
  HL_CANDLE_CLOSE,
  HL_FUNDING,
  HL_INTERVAL_MS,
  HL_OPEN_INTEREST,
  LIVE_CHAINS,
  MIN_LEAD_SECS,
  OVERNIGHT_RATE,
  SKY_PRODUCTS,
  SKY_SAVINGS,
  TOKEN_SUPPLY,
  TREASURY_YIELD,
  checkOpenable,
  dataPointTimes,
  normalizeParams,
  type TemplateId,
  type TemplateInfo,
  type TemplateParams,
} from "./catalog/rules";

export const TEMPLATE_LABEL: Record<TemplateId, string> = {
  "hl.candle.close@1": "Candle close price",
  "hl.funding@1": "Funding rate",
  "hl.openInterest@1": "Open interest",
  "token.supply@1": "Stablecoin supply",
  "sky.savingsRate@1": "Sky savings rate",
  "bls.cpiYoy@1": "CPI inflation, YoY",
  "bls.value@1": "CPI index level",
  "fed.target@1": "Fed funds target",
  "treasury.yield@1": "Treasury yield",
  "rates.overnight@1": "SOFR / EFFR",
};

export const FAMILY_LABEL: Record<TemplateInfo["family"], string> = {
  crypto: "Crypto · Hyperliquid, on-chain",
  macro: "Macro · BLS",
  rates: "Rates · Fed, Treasury, NY Fed, Sky",
};

/** One line on what the template takes and how far ahead it can close. */
export const TEMPLATE_LIMITS: Record<TemplateId, string> = {
  "hl.candle.close@1": "SOL, BTC or ETH · 1h, 4h or 1d candle · closes within 30 days",
  "hl.funding@1": "SOL, BTC or ETH · one hourly payment, as a fraction per hour · within 30 days",
  "hl.openInterest@1": "SOL, BTC or ETH · in coins, read within 2 min after one UTC hour · within 30 days",
  "token.supply@1": "USDC, USDT, PYUSD on Solana; USDC, USDT, USDS, USDe on Ethereum · whole tokens at one UTC hour · within 400 days",
  "sky.savingsRate@1": "sUSDS or sDAI APY on Ethereum, as a fraction (0.0375 = 3.75%) · at one UTC hour · within 400 days",
  "bls.cpiYoy@1": "Headline %, 1 decimal · closes 10 min before the 08:30 ET release",
  "bls.value@1": "CPI-U index level, not seasonally adjusted (never revised) · one month",
  "fed.target@1": "Upper or lower bound after a scheduled FOMC meeting",
  "treasury.yield@1": "1M to 30Y par yield (H.15) for one business day",
  "rates.overnight@1": "One business day, published the next morning",
};

/** What the agent refuses, for the "won't build" strip. */
export const WONT_BUILD = ["“touches 80 this week”", "price ranges", "averages", "other coins", "sports, elections", "social media"];

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (m: string) => `${MONTHS[+m.slice(5) - 1]} ${m.slice(0, 4)}`;
const shortDay = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function openable(raw: Record<string, unknown>, nowSecs: number): TemplateParams | null {
  try {
    const p = normalizeParams(raw);
    checkOpenable(p, nowSecs);
    return p;
  } catch {
    return null;
  }
}

/** Weekdays from `days` back to `n` ahead, as YYYY-MM-DD. */
function weekdays(nowSecs: number, back: number, n: number): string[] {
  const out: string[] = [];
  const day0 = Math.floor(nowSecs / 86_400) * 86_400_000;
  for (let i = -back; i < n; i++) {
    const ms = day0 + i * 86_400_000;
    if (![0, 6].includes(new Date(ms).getUTCDay())) out.push(isoDay(ms));
  }
  return out;
}

/** The first data point of each template a market can open on now (default parameters for the rest). */
export function nextDataPoint(id: TemplateId, nowSecs: number): TemplateParams | null {
  switch (id) {
    case HL_CANDLE_CLOSE: {
      const len = HL_INTERVAL_MS["1h"];
      let start = Math.floor((nowSecs * 1000) / len) * len;
      while ((start + len) / 1000 < nowSecs + MIN_LEAD_SECS) start += len;
      return openable({ template: id, coin: "SOL", interval: "1h", candleStartMs: start }, nowSecs);
    }
    case HL_FUNDING:
      for (let h = 0; h < 3; h++) {
        const p = openable({ template: id, coin: "BTC", hour: new Date((Math.floor(nowSecs / 3600) + h) * 3_600_000).toISOString().slice(0, 13) }, nowSecs);
        if (p) return p;
      }
      return null;
    case HL_OPEN_INTEREST:
      for (let h = 1; h < 4; h++) {
        const p = openable({ template: id, coin: "BTC", hour: new Date((Math.floor(nowSecs / 3600) + h) * 3_600_000).toISOString().slice(0, 13) }, nowSecs);
        if (p) return p;
      }
      return null;
    case TOKEN_SUPPLY:
      return firstOf(nextMidnights(nowSecs, 3).map((hour) => ({ template: id, chain: "solana", token: "USDC", hour })), nowSecs);
    case SKY_SAVINGS:
      return firstOf(nextMidnights(nowSecs, 3).map((hour) => ({ template: id, product: "susds", hour })), nowSecs);
    case BLS_CPI_YOY:
      return firstOf(Object.keys(CPI_RELEASES).map((month) => ({ template: id, month })), nowSecs);
    case BLS_VALUE:
      return firstOf(Object.keys(CPI_RELEASES).map((month) => ({ template: id, series: "cpi", month })), nowSecs);
    case FED_TARGET:
      return firstOf(FOMC_MEETINGS.map((meeting) => ({ template: id, meeting, bound: "upper" })), nowSecs);
    case TREASURY_YIELD:
      return firstOf(weekdays(nowSecs, 0, 10).map((date) => ({ template: id, tenor: "10Y", date })), nowSecs);
    case OVERNIGHT_RATE:
      return firstOf(weekdays(nowSecs, 4, 10).map((date) => ({ template: id, rate: "sofr", date })), nowSecs);
  }
}

/** The next `n` 00:00 UTC hours (`YYYY-MM-DDTHH`) after now: a slow live value is asked about at a day's start. */
function nextMidnights(nowSecs: number, n: number): string[] {
  const day = Math.floor(nowSecs / 86_400) + 1;
  return Array.from({ length: n }, (_, i) => `${isoDay((day + i) * 86_400_000)}T00`);
}

function firstOf(raws: Record<string, unknown>[], nowSecs: number): TemplateParams | null {
  for (const r of raws) {
    const p = openable(r, nowSecs);
    if (p) return p;
  }
  return null;
}

/** The next data point in a few words, for a template card ("Nov 2026 CPI, out Dec 10"). */
export function nextLabel(p: TemplateParams | null): string {
  if (!p) return "Nothing scheduled can open now";
  const close = dataPointTimes(p).closesAt * 1000;
  const at = new Date(close).toISOString().slice(11, 16);
  switch (p.template) {
    case HL_CANDLE_CLOSE:
      return `Next: SOL 1h candle closing ${at} UTC`;
    case HL_FUNDING:
      return `Next: the payment at ${p.hour.slice(11)}:00 UTC`;
    case HL_OPEN_INTEREST:
      return `Next: BTC open interest at ${p.hour.slice(11)}:00 UTC`;
    case TOKEN_SUPPLY:
      return `Next: ${p.token} on ${LIVE_CHAINS[p.chain].label} at 00:00 UTC ${shortDay(p.hour.slice(0, 10))}`;
    case SKY_SAVINGS:
      return `Next: the rate at 00:00 UTC ${shortDay(p.hour.slice(0, 10))}`;
    case BLS_CPI_YOY:
      return `Next: ${monthName(p.month)} CPI, out ${shortDay(CPI_RELEASES[p.month]!)}`;
    case BLS_VALUE:
      return `Next: ${monthName(p.month)} index, out ${shortDay(CPI_RELEASES[p.month]!)}`;
    case FED_TARGET:
      return `Next: the ${shortDay(p.meeting)} FOMC meeting`;
    case TREASURY_YIELD:
      return `Next: ${shortDay(p.date)}, trading to ${at} UTC`;
    case OVERNIGHT_RATE:
      return `Next: ${shortDay(p.date)}'s rate, trading to ${shortDay(isoDay(close))} ${at} UTC`;
  }
}

/** Live prices for the crypto examples, when known. */
export interface LiveHints {
  mids?: Record<string, string>;
  /** Hyperliquid open interest per perp, in coins. */
  openInterest?: Record<string, string>;
  /** USDC supply on Solana now, in whole tokens (gateway preview of the example's source). */
  solanaUsdcSupply?: string;
  /** sUSDS APY now, as a fraction (gateway preview). */
  susdsApy?: string;
}

const roundTo = (x: number, step: number) => Math.round(x / step) * step;

/** An example market per template, on its next data point so it can open now: the question and its fields. */
export interface ExampleMarket {
  question: string;
  params: TemplateParams;
  op: "gt" | "gte" | "lt" | "lte";
  /** Empty when the threshold depends on a live price that is not known yet. */
  threshold: string;
}

export function exampleMarket(id: TemplateId, nowSecs: number, live: LiveHints = {}): ExampleMarket | null {
  const p = nextDataPoint(id, nowSecs);
  if (!p) return null;
  const ex = (question: string, op: ExampleMarket["op"], threshold: string): ExampleMarket => ({ question, params: p, op, threshold });
  switch (p.template) {
    case HL_CANDLE_CLOSE: {
      const mid = Number(live.mids?.SOL);
      const at = new Date(dataPointTimes(p).closesAt * 1000).toISOString().slice(11, 16);
      if (mid > 0) {
        const t = roundTo(mid, 0.5).toFixed(1);
        return ex(`Will SOL close above ${t} at ${at} UTC?`, "gt", t);
      }
      return ex(`Will SOL's 1h candle close higher than now at ${at} UTC?`, "gt", "");
    }
    case HL_FUNDING:
      return ex(`Will BTC's funding paid at ${p.hour.slice(11)}:00 UTC be negative?`, "lt", "0");
    case HL_OPEN_INTEREST: {
      const oi = Number(live.openInterest?.BTC);
      const at = `${p.hour.slice(11)}:00 UTC`;
      if (oi > 0) {
        const t = String(roundTo(oi, 500));
        return ex(`Will BTC open interest on Hyperliquid be above ${Number(t).toLocaleString("en-US")} BTC at ${at}?`, "gt", t);
      }
      return ex(`Will BTC open interest on Hyperliquid be higher than now at ${at}?`, "gt", "");
    }
    case TOKEN_SUPPLY: {
      const now = Number(live.solanaUsdcSupply);
      const on = shortDay(p.hour.slice(0, 10));
      if (now > 0) {
        // A round step above the current supply: 100 million USDC.
        const t = String(Math.ceil(now / 1e8) * 1e8);
        return ex(`Will USDC supply on Solana be above ${(Number(t) / 1e9).toFixed(1)} billion at 00:00 UTC ${on}?`, "gt", t);
      }
      return ex(`Will USDC supply on Solana be higher than now at 00:00 UTC ${on}?`, "gt", "");
    }
    case SKY_SAVINGS: {
      const now = Number(live.susdsApy);
      const on = shortDay(p.hour.slice(0, 10));
      if (now > 0) {
        const t = (Math.round(now * 400) / 400).toFixed(4); // the nearest quarter point
        return ex(`Will the ${SKY_PRODUCTS.susds.label} be at least ${(Number(t) * 100).toFixed(2)}% APY at 00:00 UTC ${on}?`, "gte", t);
      }
      return ex(`Will the ${SKY_PRODUCTS.susds.label} APY be higher than now at 00:00 UTC ${on}?`, "gte", "");
    }
    case BLS_CPI_YOY:
      return ex(`Will ${monthName(p.month)} CPI inflation be at least 3.0%?`, "gte", "3.0");
    case BLS_VALUE:
      return ex(`Will the ${monthName(p.month)} CPI-U index be above 330?`, "gt", "330");
    case FED_TARGET:
      return ex(`Will the Fed's upper bound be below 3.75% after the ${shortDay(p.meeting)} meeting?`, "lt", "3.75");
    case TREASURY_YIELD:
      return ex(`Will the 10-year Treasury yield be above 4.25% on ${shortDay(p.date)}?`, "gt", "4.25");
    case OVERNIGHT_RATE:
      return ex(`Will SOFR be below 3.9% on ${shortDay(p.date)}?`, "lt", "3.9");
  }
}

/** The example question alone. */
export function exampleQuestion(id: TemplateId, nowSecs: number, live: LiveHints = {}): string | null {
  return exampleMarket(id, nowSecs, live)?.question ?? null;
}

/** Calendar answers to an agent question about this template: the next few openable data points. */
export function quickReplies(id: TemplateId | null, nowSecs: number): { label: string; reply: string }[] {
  const take = (raws: Record<string, unknown>[]) => raws.map((r) => openable(r, nowSecs)).filter((p): p is TemplateParams => p !== null).slice(0, 3);
  switch (id) {
    case BLS_CPI_YOY:
    case BLS_VALUE: {
      return take(Object.keys(CPI_RELEASES).map((month) => ({ template: id, series: "cpi", month }))).map((p) => {
        const m = (p as { month: string }).month;
        return { label: `${monthName(m)} · out ${shortDay(CPI_RELEASES[m]!)}`, reply: `The ${monthName(m)} data` };
      });
    }
    case FED_TARGET:
      return take(FOMC_MEETINGS.map((meeting) => ({ template: id, meeting, bound: "upper" }))).map((p) => {
        const m = (p as { meeting: string }).meeting;
        return { label: `${shortDay(m)} meeting`, reply: `After the ${m} meeting` };
      });
    case TREASURY_YIELD:
    case OVERNIGHT_RATE:
      return take(weekdays(nowSecs, id === OVERNIGHT_RATE ? 4 : 0, 10).map((date) => ({ template: id, tenor: "10Y", rate: "sofr", date }))).map((p) => {
        const d = (p as { date: string }).date;
        return { label: shortDay(d), reply: `For ${d}` };
      });
    default:
      return [];
  }
}

/** A time field's options, the value used, and that value when it can no longer open a market. */
export interface TimeChoice {
  options: string[];
  value: string;
  closed: string | null;
}

/**
 * The options for a time field are the candidates that can still open a market. An explicit choice
 * (the creator's or the agent's) is kept even outside them, further out or no longer openable, so a
 * re-render never swaps the data point unasked; `closed` then names it and the form's checks block
 * create. Only an empty field takes the first openable candidate.
 */
export function chooseTime(candidates: readonly string[], cur: string, opens: (v: string) => boolean): TimeChoice {
  const ok = candidates.filter(opens);
  if (!cur) return { options: ok, value: ok[0] ?? "", closed: null };
  const options = ok.includes(cur) ? ok : [...ok, cur].sort();
  return { options, value: cur, closed: opens(cur) ? null : cur };
}
