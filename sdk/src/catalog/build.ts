/**
 * The source each template reads, and the check that a stored source is one of them.
 *
 * The resolver program cannot parse a source: it only checks `keccak(preimage) == source_id`, and
 * `resolve` accepts rounds from `observe_after` up to `observe_before` (0: no end). A source that reads
 * a live value with no end would let a cranker pay for rounds until one lands on the side it wants.
 * Dated templates read one fixed data point in exact mode, named inside the source document, so it is
 * part of the source id and every round signs the same value. Live templates (open interest, stablecoin
 * supply, the Sky savings rate) name no time: their markets share one source per coin, token or product
 * and are pinned by the binding's 2-minute window, so `recognizeSource` needs the binding's
 * `observe_after` to say which hour it reads.
 *
 * Except `bls.cpiYoy`, each builds the same bytes as the Molpha Data catalog template it names
 * (molpha-data `catalog/`), so a market shares its source id with that feed;
 * `fixtures/catalog_golden.json` holds the catalog's bytes and the tests compare against them.
 *
 * `recognizeSource` reads the parameters back out of a preimage, rebuilds the source, and compares
 * bytes, so any edit (a widened window, an extra field, another URL) is not recognised.
 *
 * Copied byte for byte into the app with `rules.ts`.
 */
import { defineSource, parseCanonicalSource, sx, type ParsedSource } from "@molpha/sdk";
import {
  BLS_CPI_YOY,
  BLS_SERIES,
  BLS_VALUE,
  FED_TARGET,
  HL_CANDLE_CLOSE,
  HL_FUNDING,
  HL_INTERVAL_MS,
  HL_OI_COINS,
  HL_OPEN_INTEREST,
  LIVE_CHAINS,
  OVERNIGHT_RATE,
  SKY_PRODUCTS,
  SKY_SAVINGS,
  SUPPLY_TOKENS,
  TOKEN_SUPPLY,
  supplyToken,
  TREASURY_YIELD,
  dataPointTimes,
  dateMs,
  fomcEffectiveDate,
  FOMC_MEETINGS,
  normalizeParams,
  valueOf,
  type BlsSeries,
  type HlInterval,
  type TemplateId,
  type TemplateParams,
  type Tenor,
} from "./rules.js";

const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
const BLS_URL = "https://api.bls.gov/publicAPI/v2/timeseries/data/";
const NYFED_URL = { sofr: "https://markets.newyorkfed.org/api/rates/secured/sofr/search.json", effr: "https://markets.newyorkfed.org/api/rates/unsecured/effr/search.json" };
const H15_URL = "https://www.federalreserve.gov/datadownload/Output.aspx?rel=H15&series=bf17364827e38702b42a58cf8eaa3f78";
const H15_DATE_COL = "Unique Identifier: ";
const TENOR_SERIES: Record<Tenor, string> = {
  "1M": "RIFLGFCM01_N.B", "3M": "RIFLGFCM03_N.B", "6M": "RIFLGFCM06_N.B",
  "1Y": "RIFLGFCY01_N.B", "2Y": "RIFLGFCY02_N.B", "3Y": "RIFLGFCY03_N.B", "5Y": "RIFLGFCY05_N.B",
  "7Y": "RIFLGFCY07_N.B", "10Y": "RIFLGFCY10_N.B", "20Y": "RIFLGFCY20_N.B", "30Y": "RIFLGFCY30_N.B",
};

/**
 * The close of one Hyperliquid candle, int256 with 4 decimals. Nodes refuse to sign (the `$ts`
 * assert) until the candle has closed, and refuse an answer that is not exactly that candle.
 */
export function hlCandleClose(coin: string, interval: HlInterval, startMs: number): ParsedSource {
  const p = normalizeParams({ template: HL_CANDLE_CLOSE, coin, interval, candleStartMs: startMs });
  return buildSource(p);
}

/** Molpha Data's "final" Ethereum read: the finalized block at the round's time minus the lag. */
const ETHEREUM_FINAL = { mode: "finalized", lagMs: String(LIVE_CHAINS.ethereum.lagSecs * 1000) } as const;

const hlPost = (body: string, fields: Record<string, string>) =>
  sx.httpInput({ url: HL_INFO_URL, method: "POST", body: { contentType: "application/json", text: body }, decode: sx.jsonDecode(fields) });

/** NY Fed reference rates: one day's row, `field` of it (catalog `rates.reference`, `rates.fomcTarget`). */
function nyFed(rate: "sofr" | "effr", date: string, field: string): ParsedSource {
  return defineSource({
    inputs: {
      r: sx.httpInput({
        url: `${NYFED_URL[rate]}?startDate=${date}&endDate=${date}`,
        decode: sx.jsonDecode({ date: "$.refRates[0].effectiveDate", n: "$.refRates.length()", type: "$.refRates[0].type", value: `$.refRates[0].${field}` }),
      }),
    },
    assert: [sx.eq(sx.ref("r.n"), sx.cst("1")), sx.eq(sx.ref("r.type"), sx.strLit(rate.toUpperCase())), sx.eq(sx.ref("r.date"), sx.strLit(date))],
    transform: sx.ref("r.value"),
    output: { type: "int256", decimals: 5 },
  });
}

/** The source of one data point. Throws on parameters `normalizeParams` would refuse. */
export function buildSource(params: TemplateParams): ParsedSource {
  const p = normalizeParams(params as unknown as Record<string, unknown>);
  switch (p.template) {
    case HL_CANDLE_CLOSE: {
      const len = HL_INTERVAL_MS[p.interval];
      const body = JSON.stringify({ type: "candleSnapshot", req: { coin: p.coin, interval: p.interval, startTime: p.candleStartMs, endTime: p.candleStartMs + len - 1 } });
      return defineSource({
        inputs: { r: hlPost(body, { n: "$.length()", coin: "$[0].s", interval: "$[0].i", close: "$[0].c" }) },
        assert: [
          sx.eq(sx.ref("r.n"), sx.cst("1")),
          sx.eq(sx.ref("r.coin"), sx.strLit(p.coin)),
          sx.eq(sx.ref("r.interval"), sx.strLit(p.interval)),
          sx.gte(sx.ref("$ts"), sx.cst(String((p.candleStartMs + len) / 1000))),
        ],
        transform: sx.rescale(sx.num(sx.ref("r.close")), { scale: 4 }),
        output: { type: "int256", decimals: 4 },
      });
    }
    case HL_FUNDING: {
      // Catalog perp.hyperliquid.funding (core dex, a settled hour, unit hourly): the one row stamped in
      // `hour`, which is the payment made at its top for the hour before.
      const start = dateMs(p.hour.slice(0, 10)) + Number(p.hour.slice(11)) * 3_600_000;
      const body = JSON.stringify({ type: "fundingHistory", coin: p.coin, startTime: start, endTime: start + 3_600_000 - 1 });
      return defineSource({
        inputs: { r: hlPost(body, { coin: "$[0].coin", n: "$.length()", rate: "$[0].fundingRate" }) },
        assert: [sx.eq(sx.ref("r.n"), sx.cst("1")), sx.eq(sx.ref("r.coin"), sx.strLit(p.coin))],
        transform: sx.num(sx.ref("r.rate"), "dec"),
        output: { type: "int256", decimals: 18 },
      });
    }
    case HL_OPEN_INTEREST: {
      // Catalog perp.hyperliquid.openInterest (core dex): the coin's row of metaAndAssetCtxs, in tolerance
      // mode (nodes read a few seconds apart; the median is signed). No time: the binding's window pins it.
      const i = HL_OI_COINS[p.coin];
      return defineSource({
        inputs: { r: hlPost(JSON.stringify({ type: "metaAndAssetCtxs" }), { name: `$[0].universe[${i}].name`, openInterest: `$[1][${i}].openInterest` }) },
        assert: [sx.eq(sx.ref("r.name"), sx.strLit(p.coin))],
        transform: sx.num(sx.ref("r.openInterest"), "dec"),
        output: { type: "int256", decimals: 18 },
        aggregation: { maxDeviationBps: "25", maxAgeMs: "10000" },
      });
    }
    case TOKEN_SUPPLY: {
      // Catalog token.supply at the "final" profile, its decimals written in as Molpha Data does. Solana:
      // the mint's supply in tolerance mode (nodes read a few slots apart; the median is signed). Ethereum:
      // totalSupply() in exact mode at the finalized block the round's timestamp pins.
      const t = supplyToken(p.chain, p.token);
      if (p.chain === "solana") {
        return defineSource({
          inputs: { token: sx.svmTokenSupply({ chain: LIVE_CHAINS.solana.caip2, mint: t.address, commitment: "finalized", maxAgeMs: "60000" }) },
          transform: sx.shift(sx.ref("token.amount"), -t.decimals),
          output: { type: "int256", decimals: t.decimals },
          aggregation: { maxDeviationBps: "10", maxAgeMs: "10000" },
        });
      }
      return defineSource({
        inputs: { token: sx.evmCall({ chain: LIVE_CHAINS.ethereum.caip2, to: t.address, sig: "totalSupply()", args: [], finality: ETHEREUM_FINAL, decode: sx.abiDecode(["uint256"], { supply: "0" }) }) },
        transform: sx.shift(sx.ref("token.supply"), -t.decimals),
        output: { type: "uint256", decimals: t.decimals },
      });
    }
    case SKY_SAVINGS: {
      // Catalog savings.sky (field apy) on Ethereum: rate^31,536,000 - 1 from the per-second ray, in exact
      // mode at the finalized block the round's timestamp pins.
      const sp = SKY_PRODUCTS[p.product];
      const rate = sx.shift(sx.ref("rate.v"), -27);
      const year = sx.pow(sx.pow(rate, sx.cst("31536"), { scale: 27, round: "down" }), sx.cst("1000"), { scale: 27, round: "down" });
      return defineSource({
        inputs: { rate: sx.evmCall({ chain: LIVE_CHAINS.ethereum.caip2, to: sp.to, sig: sp.sig, args: [], finality: ETHEREUM_FINAL, decode: sx.abiDecode(["uint256"], { v: "0" }) }) },
        assert: [sx.gte(sx.ref("rate.v"), sx.cst("1000000000000000000000000000"))],
        transform: sx.rescale(sx.sub(year, sx.cst("1")), { scale: 18, round: "halfEven" }),
        output: { type: "uint256", decimals: 18 },
      });
    }
    case BLS_VALUE: {
      // Catalog macro.bls with access=keyless: the keyed form cannot be previewed, so a keeper could not check it before paying.
      const series = BLS_SERIES[p.series];
      const year = p.month.slice(0, 4);
      const row = `$.Results.series[0].data[?(@.period=='M${p.month.slice(5)}')]`;
      return defineSource({
        inputs: {
          r: sx.httpInput({
            url: `${BLS_URL}${series}?startyear=${year}&endyear=${year}`,
            decode: sx.jsonDecode({ series: "$.Results.series[0].seriesID", status: "$.status", value: `${row}.value`, year: `${row}.year` }),
          }),
        },
        assert: [sx.eq(sx.ref("r.status"), sx.strLit("REQUEST_SUCCEEDED")), sx.eq(sx.ref("r.series"), sx.strLit(series)), sx.eq(sx.ref("r.year"), sx.strLit(year))],
        transform: sx.num(sx.ref("r.value"), "dec"),
        output: { type: "int256", decimals: 6 },
      });
    }
    case BLS_CPI_YOY: {
      // Not in the catalog: 100 * (index - index a year earlier) / index a year earlier, rounded once to
      // one decimal, half up, as BLS rounds the published 12-month change.
      const series = BLS_SERIES.cpi;
      const year = Number(p.month.slice(0, 4));
      const period = `M${p.month.slice(5)}`;
      const at = (y: number) => `$.Results.series[0].data[?(@.year=='${y}' && @.period=='${period}')].value`;
      const now = sx.num(sx.ref("r.now"), "dec");
      const before = sx.num(sx.ref("r.before"), "dec");
      return defineSource({
        inputs: {
          r: sx.httpInput({
            url: `${BLS_URL}${series}?startyear=${year - 1}&endyear=${year}`,
            decode: sx.jsonDecode({ before: at(year - 1), now: at(year), series: "$.Results.series[0].seriesID", status: "$.status" }),
          }),
        },
        assert: [sx.eq(sx.ref("r.status"), sx.strLit("REQUEST_SUCCEEDED")), sx.eq(sx.ref("r.series"), sx.strLit(series))],
        transform: sx.div(sx.mul(sx.sub(now, before), sx.cst("100")), before, { scale: 1, round: "halfUp" }),
        output: { type: "int256", decimals: 1 },
      });
    }
    case FED_TARGET:
      // Catalog rates.fomcTarget on the day the meeting's range takes effect.
      return nyFed("effr", fomcEffectiveDate(p.meeting), p.bound === "upper" ? "targetRateTo" : "targetRateFrom");
    case TREASURY_YIELD: {
      // Catalog treasury.parYield for one date.
      const series = TENOR_SERIES[p.tenor];
      const col = `H15/H15/${series}`;
      const us = `${p.date.slice(5, 7)}/${p.date.slice(8, 10)}/${p.date.slice(0, 4)}`;
      return defineSource({
        inputs: {
          r: sx.httpInput({
            url: `${H15_URL}&lastobs=&from=${us}&to=${us}&filetype=csv&label=omit&layout=seriescolumn`,
            decode: sx.csvDecode({
              header: true,
              delimiter: ",",
              trim: false,
              fields: { head: { col, row: { index: 0 } }, value: { col, row: { match: { col: H15_DATE_COL, eq: p.date } } } },
            }),
          }),
        },
        assert: [sx.eq(sx.ref("r.head"), sx.strLit(series))],
        transform: sx.num(sx.ref("r.value"), "dec"),
        output: { type: "int256", decimals: 5 },
      });
    }
    case OVERNIGHT_RATE:
      // Catalog rates.reference for one date.
      return nyFed(p.rate, p.date, "percentRate");
  }
}

// --- Recognition ---------------------------------------------------------------------------------

interface DocShape {
  inputs?: Record<string, { kind?: unknown; chain?: unknown; read?: { url?: unknown; body?: { text?: unknown } | null; method?: unknown; mint?: unknown; to?: unknown }; decode?: { fields?: Record<string, { path?: unknown; col?: unknown; row?: { match?: { eq?: unknown } | null } }> } }>;
}

/** The parameters a source names, if it has a template's shape; `recognizeSource` then rebuilds and compares. */
function guessParams(doc: DocShape, observeAfter?: number): Record<string, unknown> | null {
  const chainRead = guessChainRead(doc);
  if (chainRead) {
    // Live: the hour is the binding's observe_after less the read's lag, which must be on the hour.
    const lag = LIVE_CHAINS[chainRead.chain].lagSecs;
    if (observeAfter === undefined || (observeAfter - lag) % 3600 !== 0) return null;
    return { ...chainRead.params, hour: new Date((observeAfter - lag) * 1000).toISOString().slice(0, 13) };
  }
  const r = doc.inputs?.r;
  const url = typeof r?.read?.url === "string" ? r.read.url : "";
  const fields = r?.decode?.fields ?? {};
  const path = (k: string) => (typeof fields[k]?.path === "string" ? (fields[k]!.path as string) : "");
  if (url === HL_INFO_URL && typeof r?.read?.body?.text === "string") {
    const body = JSON.parse(r.read.body.text) as { type?: unknown; coin?: unknown; startTime?: unknown; req?: { coin?: unknown; interval?: unknown; startTime?: unknown } };
    if (body.type === "candleSnapshot") return { template: HL_CANDLE_CLOSE, coin: body.req?.coin, interval: body.req?.interval, candleStartMs: body.req?.startTime };
    if (body.type === "fundingHistory" && typeof body.startTime === "number") {
      return { template: HL_FUNDING, coin: body.coin, hour: new Date(body.startTime).toISOString().slice(0, 13) };
    }
    if (body.type === "metaAndAssetCtxs") {
      // Live: the hour is the binding's observe_after, which must be on the hour.
      const i = /^\$\[0\]\.universe\[(\d+)\]\.name$/.exec(path("name"))?.[1];
      const coin = Object.entries(HL_OI_COINS).find(([, idx]) => String(idx) === i)?.[0];
      if (!coin || observeAfter === undefined || observeAfter % 3600 !== 0) return null;
      return { template: HL_OPEN_INTEREST, coin, hour: new Date(observeAfter * 1000).toISOString().slice(0, 13) };
    }
    return null;
  }
  const bls = /^https:\/\/api\.bls\.gov\/publicAPI\/v2\/timeseries\/data\/([A-Z0-9]+)\?startyear=(\d{4})&endyear=(\d{4})$/.exec(url);
  if (bls) {
    const series = (Object.keys(BLS_SERIES) as BlsSeries[]).find((k) => BLS_SERIES[k] === bls[1]);
    const period = /period=='M(\d{2})'/.exec(path("value") || path("now"));
    if (!series || !period) return null;
    const month = `${bls[3]}-${period[1]}`;
    return Number(bls[3]) - Number(bls[2]) === 1 ? { template: BLS_CPI_YOY, month } : { template: BLS_VALUE, series, month };
  }
  const nyfed = /^https:\/\/markets\.newyorkfed\.org\/api\/rates\/(?:secured|unsecured)\/(sofr|effr)\/search\.json\?startDate=([\d-]{10})&endDate=\2$/.exec(url);
  if (nyfed) {
    const value = path("value");
    if (value === "$.refRates[0].percentRate") return { template: OVERNIGHT_RATE, rate: nyfed[1], date: nyfed[2] };
    const bound = value === "$.refRates[0].targetRateTo" ? "upper" : value === "$.refRates[0].targetRateFrom" ? "lower" : null;
    const meeting = FOMC_MEETINGS.find((m) => fomcEffectiveDate(m) === nyfed[2]);
    return bound && meeting && nyfed[1] === "effr" ? { template: FED_TARGET, meeting, bound } : null;
  }
  if (url.startsWith(`${H15_URL}&`)) {
    const col = fields.value?.col;
    const tenor = Object.entries(TENOR_SERIES).find(([, s]) => col === `H15/H15/${s}`)?.[0];
    const date = fields.value?.row?.match?.eq;
    return tenor && typeof date === "string" ? { template: TREASURY_YIELD, tenor, date } : null;
  }
  return null;
}

/** A supply or Sky savings read, by the token or contract it names; the hour comes from the binding. */
function guessChainRead(doc: DocShape): { chain: keyof typeof LIVE_CHAINS; params: Record<string, unknown> } | null {
  const token = doc.inputs?.token;
  if (token?.kind === "svm" && token.chain === LIVE_CHAINS.solana.caip2 && token.read?.method === "tokenSupply") {
    const hit = Object.entries(SUPPLY_TOKENS.solana).find(([, t]) => t.address === token.read?.mint)?.[0];
    return hit ? { chain: "solana", params: { template: TOKEN_SUPPLY, chain: "solana", token: hit } } : null;
  }
  if (token?.kind === "evm" && token.chain === LIVE_CHAINS.ethereum.caip2) {
    const hit = Object.entries(SUPPLY_TOKENS.ethereum).find(([, t]) => t.address === token.read?.to)?.[0];
    return hit ? { chain: "ethereum", params: { template: TOKEN_SUPPLY, chain: "ethereum", token: hit } } : null;
  }
  const rate = doc.inputs?.rate;
  if (rate?.kind === "evm" && rate.chain === LIVE_CHAINS.ethereum.caip2) {
    const hit = Object.entries(SKY_PRODUCTS).find(([, sp]) => sp.to === rate.read?.to)?.[0];
    return hit ? { chain: "ethereum", params: { template: SKY_SAVINGS, product: hit } } : null;
  }
  return null;
}

export interface TemplateMatch {
  template: TemplateId;
  params: TemplateParams;
  /** Trading must stop by then (unix s). For a candle, its close. */
  closesAt: number;
  /** The first time a round can read the value (unix s). */
  readyAt: number;
  /** The value's decimals (the threshold and the signed value use them). */
  decimals: number;
  /** Live templates: the closing window the binding must carry (`observe_before - observe_after`). */
  windowSecs?: number;
}

/**
 * The template a stored preimage was built from, or null when it is not byte-identical to one. A live
 * template's source names no time: pass the binding's `observe_after` to recognise it.
 */
export function recognizeSource(preimage: Uint8Array, observeAfter?: number): TemplateMatch | null {
  try {
    const raw = guessParams(parseCanonicalSource(preimage).doc as unknown as DocShape, observeAfter);
    if (!raw) return null;
    const params = normalizeParams(raw);
    if (!sameBytes(buildSource(params).bytes, preimage)) return null;
    const { closesAt, readyAt, windowSecs } = dataPointTimes(params);
    return { template: params.template, params, closesAt, readyAt, decimals: valueOf(params).decimals, ...(windowSecs ? { windowSecs } : {}) };
  } catch {
    return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
