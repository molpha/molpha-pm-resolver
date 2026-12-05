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
import { hourSecs, type TemplateParams } from "./catalog/rules";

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
    const live = c.params.template === "hl.openInterest@1" ? hourSecs((c.params as { hour: string }).hour) : undefined;
    assert.deepEqual(recognizeSource(src.bytes, live)?.params, c.params);
  }
});
