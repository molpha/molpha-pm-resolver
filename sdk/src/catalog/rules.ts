/**
 * Market templates: their parameters, calendars and times, with no imports at all, so a server route
 * can use them without loading a Solana or Molpha SDK. `build.ts` turns parameters into sources.
 *
 * This file and `build.ts` are copied byte for byte into the app (`app/src/lib/resolver/catalog/`);
 * a test there fails when the copies differ.
 *
 * Every template reads one fixed data point, and each has a time by which trading must stop
 * (`closesAt`): the candle's close, the funding settlement, the scheduled release of a statistic,
 * the FOMC statement. Most name the data point inside the source (dated templates). Live templates
 * (open interest, stablecoin supply, the Sky savings rate) read the value at round time instead; their
 * time is the binding's closing window (`windowSecs`: only a round inside `[observe_after,
 * observe_before]` counts). Nothing in a source says when its value becomes public, so the scheduled
 * releases are calendars here. A release that is delayed only makes trading stop earlier than needed;
 * releases do not come early.
 */

// --- Time ----------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTH = /^(\d{4})-(\d{2})$/;
const HOUR = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/;

/** Unix ms of a `YYYY-MM-DD` date at 00:00 UTC; throws when it is not a real date. */
export function dateMs(date: string): number {
  const m = DATE.exec(date);
  if (!m) throw new Error(`${JSON.stringify(date)} is not a date (YYYY-MM-DD)`);
  const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!);
  if (new Date(ms).toISOString().slice(0, 10) !== date) throw new Error(`${date} is not a real date`);
  return ms;
}

export const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (date: string, n: number) => isoDate(dateMs(date) + n * DAY_MS);
/** Monday to Friday. Holidays are not known here: a holiday's read fails and the market falls back. */
export const isWeekday = (date: string) => ![0, 6].includes(new Date(dateMs(date)).getUTCDay());
/** The first weekday after `date`. */
export function nextWeekday(date: string): string {
  let d = addDays(date, 1);
  while (!isWeekday(d)) d = addDays(d, 1);
  return d;
}

/** Second Sunday of March to first Sunday of November: U.S. daylight time (the 02:00 switch is ignored). */
function usDaylight(date: string): boolean {
  const ms = dateMs(date);
  const y = new Date(ms).getUTCFullYear();
  const nthSunday = (month: number, n: number) => {
    const first = Date.UTC(y, month, 1);
    return first + (((7 - new Date(first).getUTCDay()) % 7) + 7 * (n - 1)) * DAY_MS;
  };
  return ms >= nthSunday(2, 2) && ms < nthSunday(10, 1);
}

/** Unix seconds of `hh:mm` New York time on `date`. */
export function etToUnix(date: string, hh: number, mm = 0): number {
  const offset = usDaylight(date) ? 4 : 5;
  return (dateMs(date) + ((hh + offset) * 60 + mm) * 60_000) / 1000;
}

// --- Calendars -----------------------------------------------------------------------------------

/**
 * BLS release dates by reference month, all at 08:30 ET. From bls.gov/schedule/news_release/cpi.htm
 * and bls.gov/schedule/2026/home.htm for January to September 2026, read 2026-12-05.
 * December 2027 is not scheduled yet.
 */
export const CPI_RELEASES: Readonly<Record<string, string>> = {
  "2026-01": "2026-02-13", "2026-02": "2026-03-11", "2026-03": "2026-04-10", "2026-04": "2026-05-12",
  "2026-05": "2026-06-10", "2026-06": "2026-07-14", "2026-07": "2026-08-12", "2026-08": "2026-09-11",
  "2026-09": "2026-10-14", "2026-10": "2026-11-10", "2026-11": "2026-12-10", "2026-12": "2027-01-13",
  "2027-01": "2027-02-11", "2027-02": "2027-03-10", "2027-03": "2027-04-13", "2027-04": "2027-05-12",
  "2027-05": "2027-06-10", "2027-06": "2027-07-14", "2027-07": "2027-08-11", "2027-08": "2027-09-14",
  "2027-09": "2027-10-14", "2027-10": "2027-11-10", "2027-11": "2027-12-10",
};

/**
 * Last day of each scheduled FOMC meeting; the statement comes at 14:00 ET that day. From
 * federalreserve.gov/monetarypolicy/fomccalendars.htm (last updated 2026-11-18), read 2026-12-05.
 * The Fed calls each date tentative until the meeting before it confirms it.
 */
export const FOMC_MEETINGS: readonly string[] = [
  "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29", "2026-09-16", "2026-10-28", "2026-12-09",
  "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-10-27", "2027-11-17",
];

/** Stop trading this long before a scheduled release or statement, for clock skew between chains and clocks. */
export const RELEASE_MARGIN_SECS = 600;

// --- Templates -----------------------------------------------------------------------------------

/** Hyperliquid candle intervals and their length. 1m candles stop being served after ~3.5 days. */
export const HL_INTERVAL_MS = { "1m": 60_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000, "1d": 86_400_000 } as const;
export type HlInterval = keyof typeof HL_INTERVAL_MS;
/** Intervals new markets take: 1m and 15m candles expire from Hyperliquid's API within days. */
export const MARKET_INTERVALS = ["1h", "4h", "1d"] as const satisfies readonly HlInterval[];
/** A Hyperliquid perp name: letters and digits (`SOL`, `kPEPE`). Spot pairs (`@107`, `PURR/USDC`) are not taken. */
export const HL_COIN = /^[A-Za-z0-9]{1,20}$/;

/** BLS series a market may read, by the name a caller uses. */
export const BLS_SERIES = {
  /** CPI-U, U.S. city average, all items, not seasonally adjusted (1982-84=100). Never revised. */
  cpi: "CUUR0000SA0",
  // The unemployment rate (LNS14000000) is left out: it is seasonally adjusted and revised each January
  // for five years, and the keyless API only serves the latest vintage, so its value is not pinned.
} as const;
export type BlsSeries = keyof typeof BLS_SERIES;

/** Treasury par yield tenors (H.15 Treasury constant maturities). */
export const TENORS = ["1M", "3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"] as const;
export type Tenor = (typeof TENORS)[number];
export const OVERNIGHT_RATES = ["sofr", "effr"] as const;
export type OvernightRate = (typeof OVERNIGHT_RATES)[number];

export const HL_CANDLE_CLOSE = "hl.candle.close@1";
export const HL_FUNDING = "hl.funding@1";
export const BLS_VALUE = "bls.value@1";
export const BLS_CPI_YOY = "bls.cpiYoy@1";
export const FED_TARGET = "fed.target@1";
export const TREASURY_YIELD = "treasury.yield@1";
export const OVERNIGHT_RATE = "rates.overnight@1";
export const HL_OPEN_INTEREST = "hl.openInterest@1";

/** Core perps open interest is read for, with their Hyperliquid asset index (molpha-data `catalog/perps.go`). */
export const HL_OI_COINS = { BTC: 0, ETH: 1, SOL: 5 } as const;
export type HlOiCoin = keyof typeof HL_OI_COINS;
/** A live template's closing window: rounds count only within this many seconds after `observe_after`. */
export const LIVE_WINDOW_SECS = 120;

export const TOKEN_SUPPLY = "token.supply@1";
export const SKY_SAVINGS = "sky.savingsRate@1";

/**
 * Chains the live on-chain templates read, at Molpha Data's "final" profile. An Ethereum read is pinned
 * to the block at the round's timestamp minus `lagSecs` (finalized, molpha-data `chains`), so a round
 * signed `lagSecs` after the hour reads the state at the hour. Solana reads the finalized commitment at
 * round time.
 */
export const LIVE_CHAINS = {
  solana: { caip2: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", label: "Solana", lagSecs: 0 },
  ethereum: { caip2: "eip155:1", label: "Ethereum", lagSecs: 1200 },
} as const;
export type LiveChain = keyof typeof LIVE_CHAINS;

export interface SupplyTokenInfo {
  address: string;
  decimals: number;
  /** Any holder can burn their own tokens (see `SUPPLY_TOKENS`). */
  holderBurn: boolean;
}

/**
 * Stablecoins a supply market may read: the SPL mint or ERC-20 contract and its decimals, which Molpha
 * Data reads once and writes into the source (checked on chain 2026-12-05). `holderBurn`: any holder can
 * burn their own tokens and so lower the supply, after trading closes too (every SPL mint; USDS and USDe,
 * checked with eth_call 2026-12-05). Only USDC's and USDT's issuers can change their Ethereum supply.
 * Burning costs the amount burned and only moves the value down; a market is exposed to it when the
 * supply sits just above its threshold. Accepted and documented, not prevented: Solana keeps no past
 * state to read from before the close.
 */
export const SUPPLY_TOKENS = {
  solana: {
    USDC: { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, holderBurn: true },
    USDT: { address: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, holderBurn: true },
    PYUSD: { address: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", decimals: 6, holderBurn: true },
  },
  ethereum: {
    USDC: { address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, holderBurn: false },
    USDT: { address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, holderBurn: false },
    USDS: { address: "0xdc035d45d973e3ec169d2276ddab16f1e407384f", decimals: 18, holderBurn: true },
    USDe: { address: "0x4c9edd5852cd905f086c759e8383e09bff1e68b3", decimals: 18, holderBurn: true },
  },
} as const satisfies Record<LiveChain, Record<string, SupplyTokenInfo>>;
export type SupplyToken = { [C in LiveChain]: keyof (typeof SUPPLY_TOKENS)[C] }[LiveChain];
/** The tokens a chain's supply markets may read. */
export const supplyTokens = (chain: LiveChain) => Object.keys(SUPPLY_TOKENS[chain]) as SupplyToken[];
export const supplyToken = (chain: LiveChain, token: SupplyToken): SupplyTokenInfo =>
  (SUPPLY_TOKENS[chain] as Record<string, SupplyTokenInfo>)[token]!;

/** Sky savings products on Ethereum and the contract holding each per-second rate (molpha-data `savings.sky`). */
export const SKY_PRODUCTS = {
  susds: { label: "Sky Savings Rate (sUSDS)", to: "0xa3931d71877c0e7a3148cb7eb4463524fec27fbd", sig: "ssr()" },
  sdai: { label: "DAI Savings Rate (sDAI)", to: "0x197e90f9fad81970ba7976f33cbd77088e5d7cf7", sig: "dsr()" },
} as const;
export type SkyProduct = keyof typeof SKY_PRODUCTS;

/** Template ids, versioned: a change to what a template builds is a new id. */
export const TEMPLATE_IDS = [HL_CANDLE_CLOSE, HL_FUNDING, HL_OPEN_INTEREST, TOKEN_SUPPLY, SKY_SAVINGS, BLS_VALUE, BLS_CPI_YOY, FED_TARGET, TREASURY_YIELD, OVERNIGHT_RATE] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

/** The parameters of one data point, with the template that reads it. */
export type TemplateParams =
  | { template: typeof HL_CANDLE_CLOSE; coin: string; interval: HlInterval; candleStartMs: number }
  | { template: typeof HL_FUNDING; coin: string; hour: string }
  | { template: typeof HL_OPEN_INTEREST; coin: HlOiCoin; hour: string }
  | { template: typeof TOKEN_SUPPLY; chain: LiveChain; token: SupplyToken; hour: string }
  | { template: typeof SKY_SAVINGS; product: SkyProduct; hour: string }
  | { template: typeof BLS_VALUE; series: BlsSeries; month: string }
  | { template: typeof BLS_CPI_YOY; month: string }
  | { template: typeof FED_TARGET; meeting: string; bound: "upper" | "lower" }
  | { template: typeof TREASURY_YIELD; tenor: Tenor; date: string }
  | { template: typeof OVERNIGHT_RATE; rate: OvernightRate; date: string };

export interface TemplateInfo {
  id: TemplateId;
  family: "crypto" | "macro" | "rates";
  title: string;
  description: string;
  /** The signed value; a template whose value depends on its parameters gives a default here (see `valueOf`). */
  value: { type: "int256" | "uint256"; decimals: number; unit: string };
  params: { name: string; description: string; values?: readonly string[] }[];
}

/** What each template reads, for agents, forms and docs. */
export const TEMPLATES: readonly TemplateInfo[] = [
  {
    id: HL_CANDLE_CLOSE,
    family: "crypto",
    title: "Hyperliquid candle close",
    description:
      "The close price of one Hyperliquid perp candle, fixed by the candle's start time. Nodes sign only after the candle has closed, and only that candle.",
    value: { type: "int256", decimals: 4, unit: "USD" },
    params: [
      { name: "coin", description: "Hyperliquid perp name, e.g. SOL, BTC, ETH." },
      { name: "interval", description: "Candle length: 1h, 4h or 1d for new markets (1m and 15m candles expire from Hyperliquid's API within days).", values: MARKET_INTERVALS },
      { name: "candleStartMs", description: "Candle start, unix ms, on the interval grid. The market closes when the candle does." },
    ],
  },
  {
    id: HL_FUNDING,
    family: "crypto",
    title: "Hyperliquid funding rate",
    description:
      "The funding rate one Hyperliquid perp settles at the top of one UTC hour, for the hour before it, as a fraction per hour (positive: longs pay shorts). The market closes at that settlement.",
    value: { type: "int256", decimals: 18, unit: "per hour" },
    params: [
      { name: "coin", description: "Hyperliquid perp name, e.g. BTC, ETH, SOL." },
      { name: "hour", description: "The UTC hour the funding settles at, YYYY-MM-DDTHH: 2026-12-10T00 is the payment at 00:00 for 23:00-00:00." },
    ],
  },
  {
    id: HL_OPEN_INTEREST,
    family: "crypto",
    title: "Hyperliquid open interest",
    description:
      "The open interest of one Hyperliquid perp, in units of the coin, read at the top of one UTC hour: a live value, so only a round signed within 2 minutes after that hour settles the market (the median of the nodes' reads). Trading closes a minute before the hour. If nobody resolves within the 2 minutes, the fallback resolver settles it a day later.",
    value: { type: "int256", decimals: 18, unit: "coins" },
    params: [
      { name: "coin", description: "BTC, ETH or SOL.", values: Object.keys(HL_OI_COINS) },
      { name: "hour", description: "The UTC hour the value is read at, YYYY-MM-DDTHH: 2026-12-10T18 reads it between 18:00:00 and 18:02:00." },
    ],
  },
  {
    id: TOKEN_SUPPLY,
    family: "crypto",
    title: "Stablecoin supply",
    description:
      "The total supply of one stablecoin, in whole tokens, at the top of one UTC hour: a live value, so only a round signed in a 2-minute window settles the market. On Solana the mint's finalized supply is read within 2 minutes after the hour (the median of the nodes' reads). On Ethereum a round reads totalSupply() at the finalized block 20 minutes before it, so the window opens 20 minutes after the hour and reads the value at the hour. Trading closes a minute before the hour. Holders can burn their own tokens on Solana (every mint) and on Ethereum for USDS and USDe, which lowers the supply, after trading closes too: when the supply sits just above the threshold, whoever wins below it can burn the difference and cross it (it costs the amount burned). Only the issuers change Ethereum USDC and USDT supply. If nobody resolves in the window, the fallback resolver settles it a day later.",
    value: { type: "int256", decimals: 6, unit: "tokens" },
    params: [
      { name: "chain", description: "solana or ethereum.", values: Object.keys(LIVE_CHAINS) },
      { name: "token", description: "USDC, USDT or PYUSD on Solana; USDC, USDT, USDS or USDe on Ethereum.", values: [...new Set(Object.values(SUPPLY_TOKENS).flatMap((t) => Object.keys(t)))] },
      { name: "hour", description: "The UTC hour the supply is read at, YYYY-MM-DDTHH." },
    ],
  },
  {
    id: SKY_SAVINGS,
    family: "rates",
    title: "Sky savings rate",
    description:
      "The APY of the Sky Savings Rate (sUSDS) or the DAI Savings Rate (sDAI) on Ethereum, as a fraction (0.0375 is 3.75%), at the top of one UTC hour. Sky governance sets it, so nobody can move it inside the window. A round reads the rate at the finalized block 20 minutes before it, so the 2-minute window opens 20 minutes after the hour and reads the rate at the hour. Trading closes a minute before the hour; if nobody resolves in the window, the fallback resolver settles it a day later.",
    value: { type: "uint256", decimals: 18, unit: "fraction" },
    params: [
      { name: "product", description: "susds (Sky Savings Rate) or sdai (DAI Savings Rate).", values: Object.keys(SKY_PRODUCTS) },
      { name: "hour", description: "The UTC hour the rate is read at, YYYY-MM-DDTHH." },
    ],
  },
  {
    id: BLS_VALUE,
    family: "macro",
    title: "BLS monthly value",
    description:
      "One month of the CPI-U index level (U.S. city average, all items, not seasonally adjusted; never revised) as BLS publishes it. The market closes 10 minutes before the scheduled 08:30 ET release.",
    value: { type: "int256", decimals: 6, unit: "index level" },
    params: [
      { name: "series", description: "cpi (CPI-U index level), the only series.", values: Object.keys(BLS_SERIES) },
      { name: "month", description: "The reference month, YYYY-MM. Months with a scheduled release only." },
    ],
  },
  {
    id: BLS_CPI_YOY,
    family: "macro",
    title: "CPI inflation, year over year",
    description:
      "The 12-month change of CPI-U (not seasonally adjusted) for one month, in percent rounded to one decimal, the headline figure BLS publishes. The market closes 10 minutes before the scheduled 08:30 ET release.",
    value: { type: "int256", decimals: 1, unit: "percent" },
    params: [{ name: "month", description: "The reference month, YYYY-MM. Months with a scheduled release only." }],
  },
  {
    id: FED_TARGET,
    family: "rates",
    title: "Fed funds target after an FOMC meeting",
    description:
      "The upper or lower bound of the FOMC's federal funds target range on the day after a scheduled meeting, when a new range takes effect, as the New York Fed publishes it. The market closes 10 minutes before the 14:00 ET statement.",
    value: { type: "int256", decimals: 5, unit: "percent" },
    params: [
      { name: "meeting", description: "Last day of a scheduled FOMC meeting, YYYY-MM-DD.", values: FOMC_MEETINGS },
      { name: "bound", description: "upper or lower bound of the target range.", values: ["upper", "lower"] },
    ],
  },
  {
    id: TREASURY_YIELD,
    family: "rates",
    title: "Treasury par yield",
    description:
      "The U.S. Treasury par yield for one tenor on one business day, as the Federal Reserve publishes it in H.15. The market closes at 14:00 ET that day, before the quotes the curve is fitted to.",
    value: { type: "int256", decimals: 5, unit: "percent" },
    params: [
      { name: "tenor", description: "1M to 30Y.", values: TENORS },
      { name: "date", description: "The business day, YYYY-MM-DD (a weekday; on a market holiday the read fails and the market falls back)." },
    ],
  },
  {
    id: OVERNIGHT_RATE,
    family: "rates",
    title: "SOFR or EFFR",
    description:
      "The New York Fed's SOFR or EFFR for one business day, published the next business day at about 08:00 ET. The market closes 30 minutes before that.",
    value: { type: "int256", decimals: 5, unit: "percent" },
    params: [
      { name: "rate", description: "sofr or effr.", values: OVERNIGHT_RATES },
      { name: "date", description: "The business day the rate is for, YYYY-MM-DD (a weekday)." },
    ],
  },
];

export const templateInfo = (id: TemplateId): TemplateInfo => TEMPLATES.find((t) => t.id === id)!;

/** The value one data point signs: the template's, or for a supply market the token's decimals and type. */
export function valueOf(p: TemplateParams): TemplateInfo["value"] {
  if (p.template === TOKEN_SUPPLY) {
    // Molpha Data signs a Solana supply in tolerance mode (int256) and an EVM one in exact mode (uint256).
    return { type: p.chain === "solana" ? "int256" : "uint256", decimals: supplyToken(p.chain, p.token).decimals, unit: p.token };
  }
  return templateInfo(p.template).value;
}
export const isTemplateId = (v: unknown): v is TemplateId => typeof v === "string" && (TEMPLATE_IDS as readonly string[]).includes(v);

const str = (raw: Record<string, unknown>, k: string): string => {
  const v = raw[k];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${k} is required`);
  return v.trim();
};
function oneOf<T extends string>(raw: Record<string, unknown>, k: string, values: readonly T[]): T {
  const v = str(raw, k);
  const hit = values.find((x) => x.toLowerCase() === v.toLowerCase());
  if (!hit) throw new Error(`${k} must be one of ${values.join(", ")}`);
  return hit;
}
function month(raw: Record<string, unknown>, calendar: Readonly<Record<string, string>>): string {
  const v = str(raw, "month");
  if (!MONTH.test(v)) throw new Error(`month ${JSON.stringify(v)} is not YYYY-MM`);
  if (!calendar[v]) {
    const months = Object.keys(calendar);
    throw new Error(`no scheduled release for ${v}: months ${months[0]} to ${months.at(-1)}`);
  }
  return v;
}
function utcHour(raw: Record<string, unknown>): string {
  const hour = str(raw, "hour");
  const m = HOUR.exec(hour);
  if (!m || +m[4]! > 23) throw new Error(`hour ${JSON.stringify(hour)} is not a UTC hour (YYYY-MM-DDTHH)`);
  dateMs(hour.slice(0, 10));
  return hour;
}
/** Unix seconds of a `YYYY-MM-DDTHH` hour. */
export const hourSecs = (hour: string) => dateMs(hour.slice(0, 10)) / 1000 + Number(hour.slice(11)) * 3600;
function weekday(raw: Record<string, unknown>): string {
  const v = str(raw, "date");
  dateMs(v);
  if (!isWeekday(v)) throw new Error(`${v} is a weekend: pick a business day`);
  return v;
}

/** Checks raw parameters (strings, as a form or an agent sends them) and returns them typed. */
export function normalizeParams(raw: Record<string, unknown>): TemplateParams {
  const template = raw.template ?? HL_CANDLE_CLOSE;
  switch (template) {
    case HL_CANDLE_CLOSE: {
      const coin = str(raw, "coin");
      if (!HL_COIN.test(coin)) throw new Error(`coin ${JSON.stringify(coin)} is not a Hyperliquid perp name`);
      const interval = oneOf(raw, "interval", Object.keys(HL_INTERVAL_MS) as HlInterval[]);
      const candleStartMs = Number(raw.candleStartMs);
      const len = HL_INTERVAL_MS[interval];
      if (!Number.isSafeInteger(candleStartMs) || candleStartMs <= 0 || candleStartMs % len !== 0) {
        throw new Error(`candle start ${String(raw.candleStartMs)} is not on the ${interval} grid (a unix time in ms)`);
      }
      return { template: HL_CANDLE_CLOSE, coin, interval, candleStartMs };
    }
    case HL_FUNDING: {
      const coin = str(raw, "coin");
      if (!HL_COIN.test(coin)) throw new Error(`coin ${JSON.stringify(coin)} is not a Hyperliquid perp name`);
      return { template: HL_FUNDING, coin, hour: utcHour(raw) };
    }
    case HL_OPEN_INTEREST:
      return { template: HL_OPEN_INTEREST, coin: oneOf(raw, "coin", Object.keys(HL_OI_COINS) as HlOiCoin[]), hour: utcHour(raw) };
    case TOKEN_SUPPLY: {
      const chain = oneOf(raw, "chain", Object.keys(LIVE_CHAINS) as LiveChain[]);
      return { template: TOKEN_SUPPLY, chain, token: oneOf(raw, "token", supplyTokens(chain)), hour: utcHour(raw) };
    }
    case SKY_SAVINGS:
      return { template: SKY_SAVINGS, product: oneOf(raw, "product", Object.keys(SKY_PRODUCTS) as SkyProduct[]), hour: utcHour(raw) };
    case BLS_VALUE: {
      const series = oneOf(raw, "series", Object.keys(BLS_SERIES) as BlsSeries[]);
      return { template: BLS_VALUE, series, month: month(raw, CPI_RELEASES) };
    }
    case BLS_CPI_YOY:
      return { template: BLS_CPI_YOY, month: month(raw, CPI_RELEASES) };
    case FED_TARGET: {
      const meeting = str(raw, "meeting");
      if (!FOMC_MEETINGS.includes(meeting)) throw new Error(`${meeting} is not the last day of a scheduled FOMC meeting`);
      return { template: FED_TARGET, meeting, bound: oneOf(raw, "bound", ["upper", "lower"] as const) };
    }
    case TREASURY_YIELD:
      return { template: TREASURY_YIELD, tenor: oneOf(raw, "tenor", TENORS), date: weekday(raw) };
    case OVERNIGHT_RATE:
      return { template: OVERNIGHT_RATE, rate: oneOf(raw, "rate", OVERNIGHT_RATES), date: weekday(raw) };
    default:
      throw new Error(`template must be one of ${TEMPLATE_IDS.join(", ")}`);
  }
}

/** The day a new FOMC target range takes effect: the day after the meeting (every scheduled meeting ends on a Wednesday). */
export const fomcEffectiveDate = (meeting: string) => addDays(meeting, 1);

export interface DataPointTimes {
  /** Trading must stop by then (unix s): the market's `end_ts` is at most this. */
  closesAt: number;
  /** The first time a round can read the value (unix s): the market's `observe_after` is at least this. */
  readyAt: number;
  /** How long after `observe_after` the fallback resolver may act: room for a late or retried publication. */
  fallbackDelaySecs: number;
  /** Live templates only: rounds count up to this long after `observe_after` (the binding's `observe_before`). */
  windowSecs?: number;
}

const DAY = 86_400;

export function dataPointTimes(p: TemplateParams): DataPointTimes {
  switch (p.template) {
    case HL_CANDLE_CLOSE: {
      const closesAt = (p.candleStartMs + HL_INTERVAL_MS[p.interval]) / 1000;
      return { closesAt, readyAt: closesAt + 60, fallbackDelaySecs: DAY };
    }
    case HL_FUNDING: {
      // Hyperliquid stamps each payment at the top of the hour it settles (a few ms after it), for the
      // hour before; the source reads the row stamped in `hour`, so trading stops when that payment is made.
      const closesAt = hourSecs(p.hour);
      return { closesAt, readyAt: closesAt + 120, fallbackDelaySecs: DAY };
    }
    case HL_OPEN_INTEREST: {
      // A live value: read at the hour, within the window; trading stops the minute before (the
      // program wants observe_after at least 60 s after end_ts).
      const at = hourSecs(p.hour);
      return { closesAt: at - 60, readyAt: at, fallbackDelaySecs: DAY, windowSecs: LIVE_WINDOW_SECS };
    }
    case TOKEN_SUPPLY:
    case SKY_SAVINGS: {
      // The value at the hour. An Ethereum round reads the block lagSecs before its own time, so its
      // window opens lagSecs after the hour; trading still stops the minute before the hour.
      const at = hourSecs(p.hour);
      const lag = LIVE_CHAINS[p.template === SKY_SAVINGS ? "ethereum" : p.chain].lagSecs;
      return { closesAt: at - 60, readyAt: at + lag, fallbackDelaySecs: DAY, windowSecs: LIVE_WINDOW_SECS };
    }
    case BLS_VALUE:
    case BLS_CPI_YOY: {
      const release = CPI_RELEASES[p.month]!;
      return { closesAt: etToUnix(release, 8, 30) - RELEASE_MARGIN_SECS, readyAt: etToUnix(release, 8, 35), fallbackDelaySecs: 3 * DAY };
    }
    case FED_TARGET: {
      // The NY Fed publishes the effective day's EFFR, with the range, the next business day at ~09:00 ET.
      const ready = nextWeekday(fomcEffectiveDate(p.meeting));
      return { closesAt: etToUnix(p.meeting, 14, 0) - RELEASE_MARGIN_SECS, readyAt: etToUnix(ready, 9, 30), fallbackDelaySecs: 3 * DAY };
    }
    case TREASURY_YIELD:
      // H.15 carries a day's curve from the next business day.
      return { closesAt: etToUnix(p.date, 14, 0), readyAt: etToUnix(nextWeekday(p.date), 17, 0), fallbackDelaySecs: 3 * DAY };
    case OVERNIGHT_RATE: {
      const published = nextWeekday(p.date);
      return { closesAt: etToUnix(published, 7, 30), readyAt: etToUnix(published, 9, 0), fallbackDelaySecs: 3 * DAY };
    }
  }
}

/** The latest data point of the same series published by `nowSecs`, to show its value; null if none is known. */
export function latestPublished(p: TemplateParams, nowSecs: number): TemplateParams | null {
  const ready = (q: TemplateParams) => dataPointTimes(q).readyAt <= nowSecs;
  switch (p.template) {
    case HL_CANDLE_CLOSE: {
      // A candle reads as soon as it has closed (its source asserts the close, not the settle delay).
      const len = HL_INTERVAL_MS[p.interval];
      return { ...p, candleStartMs: Math.floor((nowSecs * 1000) / len) * len - len };
    }
    case HL_FUNDING: {
      let ms = Math.floor(nowSecs / 3600) * 3_600_000;
      const at = (t: number) => new Date(t).toISOString().slice(0, 13);
      if (!ready({ ...p, hour: at(ms) })) ms -= 3_600_000;
      return { ...p, hour: at(ms) };
    }
    case HL_OPEN_INTEREST:
    case TOKEN_SUPPLY:
    case SKY_SAVINGS:
      // The source names no time: previewing it reads the value now.
      return p;
    case BLS_VALUE:
    case BLS_CPI_YOY: {
      const months = Object.keys(CPI_RELEASES).filter((m) => ready({ ...p, month: m }));
      return months.length ? { ...p, month: months.at(-1)! } : null;
    }
    case FED_TARGET: {
      const done = FOMC_MEETINGS.filter((m) => ready({ ...p, meeting: m }));
      return done.length ? { ...p, meeting: done.at(-1)! } : null;
    }
    case TREASURY_YIELD:
    case OVERNIGHT_RATE: {
      let d = isoDate(nowSecs * 1000);
      for (let i = 0; i < 10; i++, d = addDays(d, -1)) if (isWeekday(d) && ready({ ...p, date: d })) return { ...p, date: d };
      return null;
    }
  }
}

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => `${MONTH_NAMES[+m.slice(5) - 1]} ${m.slice(0, 4)}`;

/** A short name of the data point, e.g. "CPI YoY, Nov 2026". */
export function describeParams(p: TemplateParams): string {
  switch (p.template) {
    case HL_CANDLE_CLOSE:
      return `${p.coin} ${p.interval} close, ${new Date(p.candleStartMs + HL_INTERVAL_MS[p.interval]).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    case HL_FUNDING:
      return `${p.coin} funding paid ${p.hour.replace("T", " ")}:00 UTC`;
    case HL_OPEN_INTEREST:
      return `${p.coin} open interest on Hyperliquid at ${p.hour.replace("T", " ")}:00 UTC`;
    case TOKEN_SUPPLY:
      return `${p.token} supply on ${LIVE_CHAINS[p.chain].label} at ${p.hour.replace("T", " ")}:00 UTC`;
    case SKY_SAVINGS:
      return `${SKY_PRODUCTS[p.product].label} APY at ${p.hour.replace("T", " ")}:00 UTC`;
    case BLS_VALUE:
      return `CPI-U index, ${monthLabel(p.month)}`;
    case BLS_CPI_YOY:
      return `CPI YoY, ${monthLabel(p.month)}`;
    case FED_TARGET:
      return `Fed funds ${p.bound} bound after ${p.meeting} FOMC`;
    case TREASURY_YIELD:
      return `${p.tenor} Treasury yield, ${p.date}`;
    case OVERNIGHT_RATE:
      return `${p.rate.toUpperCase()}, ${p.date}`;
  }
}

/** A live market's name: what it reads and when ("BTC open interest", "at 2026-12-10 18:00 UTC"); null for dated templates. */
export function liveNameParts(p: TemplateParams): [subject: string, when: string] | null {
  if (!("hour" in p) || p.template === HL_FUNDING) return null;
  const when = `at ${p.hour.replace("T", " ")}:00 UTC`;
  switch (p.template) {
    case HL_OPEN_INTEREST:
      return [`${p.coin} open interest`, when];
    case TOKEN_SUPPLY:
      return [`${p.token} supply on ${LIVE_CHAINS[p.chain].label}`, when];
    case SKY_SAVINGS:
      return [p.product === "susds" ? "Sky Savings Rate APY" : "DAI Savings Rate APY", when];
  }
}

/** Throws unless `threshold` is a decimal the data point's value can equal (at most its decimals; unsigned for uint256). */
export function checkThreshold(p: TemplateParams, threshold: string): string {
  const t = threshold.trim();
  const { type, decimals: d } = valueOf(p);
  const sign = type === "uint256" ? "" : "-?";
  if (!new RegExp(`^${sign}\\d+(\\.\\d{1,${d}})?$`).test(t)) throw new Error(`threshold: a ${type === "uint256" ? "non-negative " : ""}decimal number with at most ${d} decimals`);
  return t;
}

/** Margin over pm-AMM's `end_ts > now + 300` for the time between building and landing. */
export const MIN_LEAD_SECS = 600;

/** Furthest close a market may have: Hyperliquid keeps ~5000 candles; the calendars bound the others. */
export const maxHorizonSecs = (id: TemplateId) => (id === HL_CANDLE_CLOSE || id === HL_FUNDING || id === HL_OPEN_INTEREST ? 30 : 400) * DAY;

/** The data point's times, or a message a caller can act on when a market on it cannot open now. */
export function checkOpenable(p: TemplateParams, nowSecs: number): DataPointTimes {
  const t = dataPointTimes(p);
  const at = new Date(t.closesAt * 1000).toISOString();
  if (t.closesAt < nowSecs + MIN_LEAD_SECS) throw new Error(`${describeParams(p)}: trading would close at ${at}; pick one closing at least ${MIN_LEAD_SECS / 60} minutes from now`);
  if (t.closesAt > nowSecs + maxHorizonSecs(p.template)) {
    throw new Error(`${describeParams(p)}: trading would close at ${at}; ${p.template} markets close within ${maxHorizonSecs(p.template) / DAY} days`);
  }
  return t;
}
