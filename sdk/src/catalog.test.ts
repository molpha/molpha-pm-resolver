import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { bytesToHex, formatInt256Decimal, defineSource, sx } from "@molpha/sdk";
import { templateMarketSpec } from "./spec.js";
import {
  BLS_CPI_YOY,
  buildSource,
  checkBinding,
  checkOpenable,
  checkThreshold,
  dataPointTimes,
  etToUnix,
  hourSecs,
  latestPublished,
  normalizeParams,
  recognizeSource,
  TEMPLATES,
  describeParams,
  valueOf,
  type TemplateParams,
} from "./templates.js";

const golden = JSON.parse(readFileSync(new URL("../../fixtures/catalog_golden.json", import.meta.url), "utf8")) as {
  cases: { catalog: string; params: TemplateParams; sourceId: string; canonical: string }[];
};
const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;

test("each template builds the Molpha Data catalog's bytes for the same data point", () => {
  assert.ok(golden.cases.length >= 12);
  const seen = new Set<string>();
  for (const c of golden.cases) {
    const src = buildSource(c.params);
    assert.equal(src.canonical, c.canonical, `${c.catalog} ${JSON.stringify(c.params)}`);
    assert.equal(bytesToHex(src.id), c.sourceId);
    // A live template's source names no time: the binding's observe_after gives the hour.
    const live = dataPointTimes(c.params).windowSecs ? dataPointTimes(c.params).readyAt : undefined;
    assert.deepEqual(recognizeSource(src.bytes, live)?.params, c.params);
    seen.add(c.params.template);
  }
  // Every template but the candle (golden in templates.test.ts) and CPI YoY (not in the catalog).
  assert.deepEqual([...seen].sort(), ["bls.value@1", "fed.target@1", "hl.funding@1", "hl.openInterest@1", "rates.overnight@1", "sky.savingsRate@1", "token.supply@1", "treasury.yield@1"]);
});

test("CPI YoY: one request for both years, one rounding, recognised; edits are not", () => {
  const p = normalizeParams({ template: BLS_CPI_YOY, month: "2026-11" });
  const src = buildSource(p);
  const doc = src.doc as unknown as { inputs: { r: { read: { url: string } } }; output: { decimals: string } };
  assert.equal(doc.inputs.r.read.url, "https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0?startyear=2025&endyear=2026");
  assert.equal(doc.output.decimals, "1");
  assert.deepEqual(recognizeSource(src.bytes)?.params, p);
  const twin = (url: string, round: "halfUp" | "halfEven") => {
    const at = (y: number) => `$.Results.series[0].data[?(@.year=='${y}' && @.period=='M11')].value`;
    const now = sx.num(sx.ref("r.now"), "dec");
    const before = sx.num(sx.ref("r.before"), "dec");
    return defineSource({
      inputs: { r: sx.httpInput({ url, decode: sx.jsonDecode({ before: at(2025), now: at(2026), series: "$.Results.series[0].seriesID", status: "$.status" }) }) },
      assert: [sx.eq(sx.ref("r.status"), sx.strLit("REQUEST_SUCCEEDED")), sx.eq(sx.ref("r.series"), sx.strLit("CUUR0000SA0"))],
      transform: sx.div(sx.mul(sx.sub(now, before), sx.cst("100")), before, { scale: 1, round }),
      output: { type: "int256", decimals: 1 },
    }).bytes;
  };
  const url = "https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0?startyear=2025&endyear=2026";
  assert.ok(recognizeSource(twin(url, "halfUp")), "control: the hand-built twin is recognised");
  assert.equal(recognizeSource(twin(url, "halfEven")), null, "other rounding");
  assert.equal(recognizeSource(twin(url.replace("CUUR0000SA0", "CUSR0000SA0"), "halfUp")), null, "seasonally adjusted series");
  assert.equal(recognizeSource(twin(url.replace("startyear=2025", "startyear=2024"), "halfUp")), null, "wider years");
});

test("times come from the calendars, in New York time, both sides of daylight saving", () => {
  const t = (raw: Record<string, unknown>) => dataPointTimes(normalizeParams(raw));
  // CPI for Nov 2026 comes out 2026-12-10 08:30 EST (13:30 UTC): trading stops 10 minutes before.
  assert.deepEqual(t({ template: "bls.cpiYoy@1", month: "2026-11" }), { closesAt: utc(2026, 12, 10, 13, 20), readyAt: utc(2026, 12, 10, 13, 35), fallbackDelaySecs: 3 * 86_400 });
  // CPI for May 2027: 2027-06-10 08:30 EDT (12:30 UTC).
  assert.equal(t({ template: "bls.value@1", series: "cpi", month: "2027-05" }).closesAt, utc(2027, 6, 10, 12, 20));
  // FOMC 2026-12-09: statement 14:00 EST; the range is in effect 12-10 and the NY Fed publishes it 12-11 ~09:00.
  assert.deepEqual(t({ template: "fed.target@1", meeting: "2026-12-09", bound: "upper" }), { closesAt: utc(2026, 12, 9, 18, 50), readyAt: utc(2026, 12, 11, 14, 30), fallbackDelaySecs: 3 * 86_400 });
  assert.equal(t({ template: "fed.target@1", meeting: "2027-06-09", bound: "lower" }).closesAt, utc(2027, 6, 9, 17, 50));
  // Treasury yield for Monday 2026-12-07: trading to 14:00 EST, ready Tuesday 17:00 EST.
  assert.deepEqual(t({ template: "treasury.yield@1", tenor: "10Y", date: "2026-12-07" }), { closesAt: utc(2026, 12, 7, 19), readyAt: utc(2026, 12, 8, 22), fallbackDelaySecs: 3 * 86_400 });
  // SOFR for Friday 2026-12-11 is published Monday 12-14.
  assert.equal(t({ template: "rates.overnight@1", rate: "sofr", date: "2026-12-11" }).closesAt, utc(2026, 12, 14, 12, 30));
  // Funding for 2026-12-10T23 is the payment stamped 23:00 (for 22:00-23:00): trading stops then.
  assert.deepEqual(t({ template: "hl.funding@1", coin: "BTC", hour: "2026-12-10T23" }), { closesAt: utc(2026, 12, 10, 23), readyAt: utc(2026, 12, 10, 23) + 120, fallbackDelaySecs: 86_400 });
  assert.equal(etToUnix("2026-03-08", 12), utc(2026, 3, 8, 16), "DST starts the second Sunday of March");
  assert.equal(etToUnix("2026-11-01", 12), utc(2026, 11, 1, 17), "and ends the first Sunday of November");
});

test("parameters a market cannot use are refused with a reason", () => {
  const bad: [Record<string, unknown>, RegExp][] = [
    [{ template: "treasury.yield@1", tenor: "10Y", date: "2026-12-05" }, /weekend/],
    [{ template: "treasury.yield@1", tenor: "15Y", date: "2026-12-07" }, /tenor must be one of/],
    [{ template: "rates.overnight@1", rate: "sofr", date: "2026-02-30" }, /not a real date/],
    [{ template: "fed.target@1", meeting: "2026-12-10", bound: "upper" }, /not the last day of a scheduled FOMC meeting/],
    [{ template: "bls.value@1", series: "cpi", month: "2027-12" }, /no scheduled release for 2027-12/],
    [{ template: "bls.value@1", series: "payrolls", month: "2026-11" }, /series must be one of cpi/],
    [{ template: "bls.value@1", series: "unemployment", month: "2026-11" }, /series must be one of cpi/],
    [{ template: "hl.funding@1", coin: "BTC", hour: "2026-12-10T24" }, /not a UTC hour/],
    [{ template: "hl.funding@1", coin: "@107", hour: "2026-12-10T01" }, /not a Hyperliquid perp/],
    [{ template: "oracle.anything@1" }, /template must be one of/],
  ];
  for (const [raw, re] of bad) assert.throws(() => normalizeParams(raw), re, JSON.stringify(raw));
  assert.equal((normalizeParams({ template: "bls.value@1", series: "CPI", month: "2026-12" }) as { series: string }).series, "cpi");
  assert.throws(() => checkThreshold({ template: "bls.cpiYoy@1", month: "2026-10" }, "2.85"), /at most 1 decimals/);
  assert.equal(checkThreshold({ template: "hl.funding@1", coin: "BTC", hour: "2026-12-10T00" }, " 0.0000125 "), "0.0000125");
  const now = utc(2026, 12, 5, 12);
  assert.throws(() => checkOpenable(normalizeParams({ template: "bls.cpiYoy@1", month: "2026-10" }), now), /trading would close at 2026-11-10/);
  assert.throws(() => checkOpenable(normalizeParams({ template: "hl.funding@1", coin: "BTC", hour: "2027-02-01T00" }), now), /within 30 days/);
});

test("latestPublished names the newest data point out at a time", () => {
  const now = utc(2026, 12, 5, 12); // Saturday
  const latest = (raw: Record<string, unknown>) => latestPublished(normalizeParams(raw), now);
  assert.equal((latest({ template: "bls.cpiYoy@1", month: "2027-01" }) as { month: string }).month, "2026-10");
  assert.equal((latest({ template: "bls.value@1", series: "cpi", month: "2027-01" }) as { month: string }).month, "2026-10");
  assert.equal((latest({ template: "fed.target@1", meeting: "2026-12-09", bound: "upper" }) as { meeting: string }).meeting, "2026-10-28");
  // Friday's curve is out Monday; Thursday's was out Friday.
  assert.equal((latest({ template: "treasury.yield@1", tenor: "2Y", date: "2026-12-07" }) as { date: string }).date, "2026-12-03");
  assert.equal((latest({ template: "rates.overnight@1", rate: "sofr", date: "2026-12-07" }) as { date: string }).date, "2026-12-03");
  assert.equal((latest({ template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00" }) as { hour: string }).hour, "2026-12-05T11", "the 12:00 payment reads from 12:02");
});

test("a spec on any template closes, settles and falls back by the template's times", () => {
  const now = utc(2026, 12, 5, 12);
  const base = { op: "gt" as const, fallbackResolver: web3.Keypair.generate().publicKey, collateralMint: web3.Keypair.generate().publicKey, marketId: 9n };
  const spec = templateMarketSpec({ ...base, params: { template: "bls.cpiYoy@1", month: "2026-11" }, threshold: "2.8" }, now);
  assert.equal(spec.endTs, utc(2026, 12, 10, 13, 20));
  assert.equal(spec.observeAfter, utc(2026, 12, 10, 13, 35));
  assert.equal(spec.fallbackAfter, utc(2026, 12, 10, 13, 35) + 3 * 86_400);
  assert.equal(spec.name, "CPI YoY, Nov 2026 above 2.8?");
  assert.equal(formatInt256Decimal(spec.threshold, 1), "2.8");
  assert.equal(checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs, valueKind: "int256", voidValues: [], observeAfter: 0, observeBefore: 0 }).pinned, true);
  const late = checkBinding({ preimage: spec.source.bytes, endTs: spec.endTs + 1, valueKind: "int256", voidValues: [], observeAfter: 0, observeBefore: 0 });
  assert.match(late.issues[0]!, /outcome is known while trading is open/);
  const fund = templateMarketSpec({ ...base, params: { template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00" }, threshold: "0", op: "lt" }, now);
  assert.equal(fund.observeAfter! - fund.endTs, 120);
  assert.throws(() => templateMarketSpec({ ...base, params: { template: "bls.cpiYoy@1", month: "2026-11" }, threshold: "2.85" }, now), /at most 1 decimals/);
});

test("every template has its info and at least one parameter", () => {
  for (const t of TEMPLATES) {
    assert.ok(t.title && t.description && t.params.length > 0, t.id);
    assert.ok(t.value.type === "int256" || t.value.type === "uint256", t.id);
  }
});

test("live on-chain templates: the value at the hour, an Ethereum window opening after its read lag", () => {
  const sol = normalizeParams({ template: "token.supply@1", chain: "Solana", token: "usdc", hour: "2026-12-31T00" });
  assert.deepEqual(sol, { template: "token.supply@1", chain: "solana", token: "USDC", hour: "2026-12-31T00" });
  const at = hourSecs("2026-12-31T00");
  assert.deepEqual(dataPointTimes(sol), { closesAt: at - 60, readyAt: at, fallbackDelaySecs: 86_400, windowSecs: 120 });
  const eth = normalizeParams({ template: "token.supply@1", chain: "ethereum", token: "USDe", hour: "2026-12-31T00" });
  assert.equal(dataPointTimes(eth).readyAt, at + 1200, "the finalized block 20 minutes before the round is the hour's");
  assert.equal(dataPointTimes(eth).closesAt, at - 60);
  assert.deepEqual(valueOf(sol), { type: "int256", decimals: 6, unit: "USDC" });
  assert.deepEqual(valueOf(eth), { type: "uint256", decimals: 18, unit: "USDe" });
  assert.throws(() => normalizeParams({ template: "token.supply@1", chain: "solana", token: "USDS", hour: "2026-12-31T00" }), /token must be one of USDC, USDT, PYUSD/);
  assert.throws(() => checkThreshold(eth, "-1"), /non-negative/);
  assert.equal(checkThreshold(eth, "4600000000.5"), "4600000000.5");
  // The hour comes from the binding: observe_after less the lag, on the hour; anything else is not recognised.
  const sky = normalizeParams({ template: "sky.savingsRate@1", product: "sUSDS", hour: "2027-01-01T00" });
  const skyAt = hourSecs("2027-01-01T00");
  assert.deepEqual(recognizeSource(buildSource(sky).bytes, skyAt + 1200)?.params, sky);
  assert.equal(recognizeSource(buildSource(sky).bytes, skyAt), null);
  assert.equal(recognizeSource(buildSource(sky).bytes), null);
  assert.equal(describeParams(sky), "Sky Savings Rate (sUSDS) APY at 2027-01-01 00:00 UTC");
});
