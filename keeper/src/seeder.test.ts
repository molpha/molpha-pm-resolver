import assert from "node:assert/strict";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { dataPointTimes, HL_CANDLE_CLOSE, MIN_LEAD_SECS, templateMarketSpec, TOKEN_SUPPLY } from "@molpha/pm-markets";
import { alreadyOpen, DEFAULT_RULES, nextTarget, roundToStep, rulesFromEnv, wordToDecimal, type SeedRule } from "./seeder.js";

const at = (iso: string) => Date.parse(iso) / 1000;
const rule = (id: string) => DEFAULT_RULES.find((r) => r.id === id)!;

test("roundToStep rounds to the nearest step and keeps the step's decimals", () => {
  assert.equal(roundToStep("67.098", "0.5"), "67.0");
  assert.equal(roundToStep("67.26", "0.5"), "67.5");
  assert.equal(roundToStep("8228456131.49", "10000000"), "8230000000");
  assert.equal(roundToStep("51404.6885", "100"), "51400");
  assert.equal(roundToStep("3127.5", "10"), "3130");
  assert.equal(roundToStep("0.04", "0.5"), "0.0");
  assert.throws(() => roundToStep("1", "0"));
});

test("wordToDecimal reads a value word at the template's decimals", () => {
  assert.equal(wordToDecimal("0x00000000000000000000000000000000000000000000000000000000000a3d04", 4), "67.098");
  assert.equal(wordToDecimal("000000000000000000000000000000000000000000000ae2a75bfd09ab8b4000", 18), "51404.6885");
  assert.equal(wordToDecimal("0x00", 6), "0");
  assert.throws(() => wordToDecimal(`0x8${"0".repeat(63)}`, 0));
});

test("a 1h candle rule every 3 opens the next candle closing on a multiple of 3 hours, at least 15 min out", () => {
  const p = nextTarget(rule("sol-1h"), at("2026-12-06T10:50:00Z"));
  assert.equal(p.template, HL_CANDLE_CLOSE);
  // 12:00 is a multiple of 3 hours but closes 70 min out; it is the target.
  assert.equal(new Date((p as { candleStartMs: number }).candleStartMs).toISOString(), "2026-12-06T11:00:00.000Z");
  // At 11:50 the 12:00 close is 10 min out: too close, so the 15:00 one.
  const q = nextTarget(rule("sol-1h"), at("2026-12-06T11:50:00Z"));
  assert.equal(new Date((q as { candleStartMs: number }).candleStartMs).toISOString(), "2026-12-06T14:00:00.000Z");
});

test("a 4h and a 1d candle rule open the running candle when it has 15 min left", () => {
  const p = nextTarget(rule("btc-4h"), at("2026-12-06T13:00:00Z"));
  assert.equal(new Date((p as { candleStartMs: number }).candleStartMs).toISOString(), "2026-12-06T12:00:00.000Z");
  const d = nextTarget(rule("eth-1d"), at("2026-12-06T23:50:00Z"));
  assert.equal(new Date((d as { candleStartMs: number }).candleStartMs).toISOString(), "2026-12-07T00:00:00.000Z");
});

test("an hourly rule reads at its UTC hour, today if trading can still open, else tomorrow", () => {
  const before = nextTarget(rule("usdc-supply-solana"), at("2026-12-06T17:00:00Z"));
  assert.equal(before.template, TOKEN_SUPPLY);
  assert.equal((before as { hour: string }).hour, "2026-12-06T18");
  const after = nextTarget(rule("usdc-supply-solana"), at("2026-12-06T17:50:00Z"));
  assert.equal((after as { hour: string }).hour, "2026-12-07T18");
  for (const r of DEFAULT_RULES) {
    const now = at("2026-12-06T09:17:00Z");
    assert.ok(dataPointTimes(nextTarget(r, now)).closesAt >= now + MIN_LEAD_SECS + 300, r.id);
  }
});

test("alreadyOpen matches on source and window start, not on threshold or creator", () => {
  const now = at("2026-12-06T09:00:00Z");
  const mk = (r: SeedRule, threshold: string) =>
    templateMarketSpec({ params: nextTarget(r, now), op: "gt", threshold, fallbackResolver: web3.Keypair.generate().publicKey, collateralMint: web3.Keypair.generate().publicKey }, now);
  const a = mk(rule("usdc-supply-solana"), "8230000000");
  const view = { sourceId: Uint8Array.from(Buffer.from(a.source.idHex.replace(/^0x/, ""), "hex")), observeAfter: a.observeAfter!, status: "live" as const };
  assert.ok(alreadyOpen(mk(rule("usdc-supply-solana"), "1"), [view]));
  // Live sources are shared across hours: the window start tells them apart.
  assert.ok(!alreadyOpen(mk(rule("usdc-supply-solana"), "1"), [{ ...view, observeAfter: a.observeAfter! + 86_400 }]));
  assert.ok(!alreadyOpen(mk(rule("btc-oi"), "1"), [view]));
  assert.ok(!alreadyOpen(a, [{ ...view, status: "writing" }]));
});

test("rulesFromEnv picks rules by id and refuses unknown ones", () => {
  assert.equal(rulesFromEnv(undefined).length, DEFAULT_RULES.length);
  assert.deepEqual(rulesFromEnv("btc-oi, sol-1h").map((r) => r.id), ["sol-1h", "btc-oi"]);
  assert.throws(() => rulesFromEnv("sol-1h,doge"), /doge/);
});
