import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { web3 } from "@anchor-lang/core";
import { bytesToHex, defineSource, encodeInt256Decimal, sx } from "@molpha/sdk";
import { resolverProgram } from "./client.js";
import { fixturePath } from "./fixtures.js";
import { GOLDEN_CREATOR, goldenCreate, goldenSpec } from "./golden.js";
import { bindingFieldsFromSource, createMarketV1Message, legacyCreatePlan, V1_MAX_TRANSACTION_SIZE } from "./market.js";

const program = resolverProgram(new web3.Connection("http://127.0.0.1:8899"), null);
const blockhash = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };

test("golden v1 create is current", async () => {
  const onDisk = JSON.parse(readFileSync(fixturePath("keeper_create_v1.json"), "utf8"));
  assert.deepEqual(await goldenCreate(), onDisk, "run `pnpm golden` and the Rust suite");
});

test("the HL market is created in one v1 transaction over the legacy limit", async () => {
  const { size, instructions } = await createMarketV1Message(program, GOLDEN_CREATOR, goldenSpec(), blockhash);
  assert.equal(instructions.length, 2);
  assert.ok(size > 1232 && size <= V1_MAX_TRANSACTION_SIZE, `${size} B`);
});

test("binding fields come from the source", () => {
  assert.deepEqual(bindingFieldsFromSource(goldenSpec().source), { valueKind: "int256", voidValues: [] });
  const http = (url: string) => sx.httpInput({ url, decode: sx.jsonDecode({ p: "$.p" }) });
  const candidate = (ref: string) => ({ value: sx.rescale(sx.num(sx.ref(ref)), { scale: 4 }), rules: [] });
  const policy = defineSource({
    inputs: { a: http("https://a.example/x"), b: http("https://b.example/x") },
    policy: {
      candidates: { a: candidate("a.p"), b: candidate("b.p") },
      combine: { op: "median", minQualifying: 2, maxSpreadBps: 10 },
      independence: "distinctHosts",
      fallback: sx.cst("-1"),
    },
    transform: sx.ref("$agg"),
    assert: [],
    output: { type: "int256", decimals: 4 },
  });
  const f = bindingFieldsFromSource(policy);
  assert.equal(f.valueKind, "int256");
  assert.deepEqual(f.voidValues.map(bytesToHex), [bytesToHex(encodeInt256Decimal("-1", 4))]);
});

test("client-side checks mirror the program", async () => {
  const spec = goldenSpec();
  await assert.rejects(createMarketV1Message(program, GOLDEN_CREATOR, { ...spec, fallbackResolver: web3.PublicKey.default }, blockhash), /fallback resolver is required/);
  await assert.rejects(createMarketV1Message(program, GOLDEN_CREATOR, { ...spec, ruleOp: "gt", source: { ...spec.source, doc: { ...spec.source.doc, output: { type: "bool", decimals: null } } } as any }, blockhash), /word value only takes EQ/);
});

test("legacy fallback: init + appends + create, each under 1232 bytes", async () => {
  const plan = await legacyCreatePlan(program, GOLDEN_CREATOR, goldenSpec());
  assert.equal(plan.length, 3, "854 B source: init (500) + one append (354) + create");
  for (const ixs of plan) {
    const tx = new web3.Transaction({ feePayer: GOLDEN_CREATOR, recentBlockhash: blockhash.blockhash }).add(...ixs);
    const size = 1 + 64 + tx.serializeMessage().length;
    assert.ok(size <= 1232, `legacy transaction is ${size} B`);
  }
});
