import assert from "node:assert/strict";
import { test } from "node:test";
import { TEMPLATES, checkOpenable, checkThreshold, normalizeParams } from "./catalog/rules";
import { chooseTime, exampleMarket, exampleQuestion, nextDataPoint, nextLabel, quickReplies } from "./catalog-ui";

const now = Date.UTC(2026, 11, 5, 10, 30) / 1000; // Saturday 10:30 UTC

test("every template's next data point can open now and is labelled", () => {
  for (const t of TEMPLATES) {
    const p = nextDataPoint(t.id, now);
    assert.ok(p, t.id);
    checkOpenable(p!, now);
    assert.doesNotMatch(nextLabel(p), /Nothing/);
    assert.ok(exampleQuestion(t.id, now), t.id);
  }
  assert.match(nextLabel(nextDataPoint("bls.cpiYoy@1", now)), /November 2026 CPI, out Dec 10/);
  assert.match(nextLabel(nextDataPoint("fed.target@1", now)), /Dec 9 FOMC/);
  // Friday's SOFR is out Monday: still open on Saturday.
  assert.match(nextLabel(nextDataPoint("rates.overnight@1", now)), /Dec 4's rate, trading to Dec 7 12:30 UTC/);
  assert.match(nextLabel(nextDataPoint("treasury.yield@1", now)), /Dec 7/);
});

test("every example's fields open now and its threshold fits the template", () => {
  for (const t of TEMPLATES) {
    const m = exampleMarket(t.id, now, { mids: { SOL: "63.27" }, openInterest: { BTC: "31234.56" }, solanaUsdcSupply: "7992712009.008366", susdsApy: "0.038" })!;
    assert.equal(m.params.template, t.id);
    checkOpenable(m.params, now);
    checkThreshold(m.params, m.threshold);
  }
  // Without a live price the candle example leaves the threshold to the form.
  assert.equal(exampleMarket("hl.candle.close@1", now)!.threshold, "");
  assert.equal(exampleMarket("hl.openInterest@1", now)!.threshold, "");
});

test("examples use the live mid when there is one", () => {
  assert.match(exampleQuestion("hl.candle.close@1", now, { mids: { SOL: "63.27" } })!, /above 63\.5 at 11:00 UTC/);
  assert.match(exampleQuestion("hl.candle.close@1", now)!, /higher than now/);
  assert.match(exampleQuestion("hl.openInterest@1", now, { openInterest: { BTC: "31234.56" } })!, /BTC open interest on Hyperliquid be above 31,000 BTC at \d\d:00 UTC/);
  assert.match(exampleQuestion("token.supply@1", now, { solanaUsdcSupply: "7992712009.008366" })!, /USDC supply on Solana be above 8\.0 billion at 00:00 UTC Dec \d+/);
  assert.match(exampleQuestion("sky.savingsRate@1", now, { susdsApy: "0.038" })!, /Sky Savings Rate \(sUSDS\) be at least 3\.75% APY/);
  assert.match(nextLabel(nextDataPoint("token.supply@1", now)), /USDC on Solana at 00:00 UTC/);
});

test("quick replies come from the calendar and only for dated templates", () => {
  assert.deepEqual(
    quickReplies("bls.cpiYoy@1", now).map((r) => r.label),
    ["November 2026 · out Dec 10", "December 2026 · out Jan 13", "January 2027 · out Feb 11"],
  );
  assert.equal(quickReplies("fed.target@1", now)[0]!.reply, "After the 2026-12-09 meeting");
  assert.deepEqual(quickReplies("hl.candle.close@1", now), []);
  assert.deepEqual(quickReplies(null, now), []);
});

test("a chosen data point stays chosen once it can no longer open; only an empty field takes a default", () => {
  const months = ["2026-10", "2026-11", "2026-12", "2027-01"];
  // At 13:11 UTC on Dec 10, November CPI (trading to 13:20) can still open; at 13:15 it cannot.
  const opensAt = (nowSecs: number) => (m: string) => checkOpen("bls.cpiYoy@1", m, nowSecs);
  const before = Date.UTC(2026, 11, 10, 13, 5) / 1000;
  const after = Date.UTC(2026, 11, 10, 13, 15) / 1000;
  assert.deepEqual(chooseTime(months, "2026-11", opensAt(before)), { options: ["2026-11", "2026-12", "2027-01"], value: "2026-11", closed: null });
  assert.deepEqual(chooseTime(months, "2026-11", opensAt(after)), { options: ["2026-11", "2026-12", "2027-01"], value: "2026-11", closed: "2026-11" });
  assert.deepEqual(chooseTime(months, "", opensAt(after)), { options: ["2026-12", "2027-01"], value: "2026-12", closed: null });
});

function checkOpen(template: "bls.cpiYoy@1", month: string, nowSecs: number): boolean {
  try {
    checkOpenable(normalizeParams({ template, month }), nowSecs);
    return true;
  } catch {
    return false;
  }
}
