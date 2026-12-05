/**
 * `catalog/` is a copy of `@molpha/pm-markets`' `sdk/src/catalog/` (the app cannot depend on the
 * package: its server route must not load Solana code). The copies must not drift, and both must keep
 * building the Molpha Data catalog's bytes.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { bytesToHex } from "@molpha/sdk";
import { buildSource, recognizeSource } from "./catalog/build";
import { dataPointTimes, type TemplateParams } from "./catalog/rules";

const repo = join(import.meta.dirname, "../../../..");

test("catalog/ is byte-identical to the package's, apart from import suffixes", () => {
  for (const f of ["rules.ts", "build.ts"]) {
    const pkg = readFileSync(join(repo, "sdk/src/catalog", f), "utf8").replace(/(from "\.\/[a-z]+)\.js"/g, '$1"');
    const app = readFileSync(join(import.meta.dirname, "catalog", f), "utf8");
    assert.equal(app, pkg, `app/src/lib/resolver/catalog/${f} differs from sdk/src/catalog/${f}: copy it again`);
  }
});

test("each template builds the catalog's golden bytes and is recognised", () => {
  const golden = JSON.parse(readFileSync(join(repo, "fixtures/catalog_golden.json"), "utf8")) as {
    cases: { params: TemplateParams; sourceId: string; canonical: string }[];
  };
  for (const c of golden.cases) {
    const src = buildSource(c.params);
    assert.equal(src.canonical, c.canonical);
    assert.equal(bytesToHex(src.id), c.sourceId);
    // A live source has no time in it: the hour comes from the binding's observe_after.
    // A live template's source names no time: the binding's observe_after (the hour, plus a chain's read lag) gives it.
    const t = dataPointTimes(c.params);
    const live = t.windowSecs ? t.readyAt : undefined;
    assert.deepEqual(recognizeSource(src.bytes, live)?.params, c.params);
  }
});

test("the pinned badge takes a supply or Sky savings market at its own value type and window", async () => {
  const { checkPinned } = await import("./sources");
  const { buildSource: build } = await import("./catalog/build");
  const at = Date.parse("2027-01-01T00:00:00Z") / 1000;
  for (const [params, observeAfter, valueKind] of [
    [{ template: "token.supply@1", chain: "ethereum", token: "USDS", hour: "2027-01-01T00" }, at + 1200, "uint256"],
    [{ template: "token.supply@1", chain: "solana", token: "PYUSD", hour: "2027-01-01T00" }, at, "int256"],
    [{ template: "sky.savingsRate@1", product: "sdai", hour: "2027-01-01T00" }, at + 1200, "uint256"],
  ] as const) {
    const b = { preimage: build(params as TemplateParams).bytes, endTs: at - 60, valueKind, voidValues: [], observeAfter, observeBefore: observeAfter + 120 };
    const pin = checkPinned(b);
    assert.equal(pin.pinned, true, pin.issues.join("; "));
    assert.equal(checkPinned({ ...b, valueKind: valueKind === "int256" ? "uint256" : "int256" }).pinned, false);
    assert.equal(checkPinned({ ...b, endTs: at + 60 }).pinned, false, "trading open past the hour");
    assert.equal(checkPinned({ ...b, observeAfter: observeAfter + 600, observeBefore: observeAfter + 720 }).pinned, false, "a window off the hour (plus the read lag)");
  }
});
