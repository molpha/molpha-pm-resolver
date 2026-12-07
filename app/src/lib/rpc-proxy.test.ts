import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_BATCH, checkRpcBody, sameOrigin } from "./rpc-proxy";

const call = (method: string) => ({ jsonrpc: "2.0", id: 1, method, params: [] });

test("allowed methods pass, alone or in a batch", () => {
  assert.deepEqual(checkRpcBody(call("getAccountInfo")), { ok: true });
  assert.deepEqual(checkRpcBody([call("getLatestBlockhash"), call("sendTransaction"), call("simulateTransaction")]), { ok: true });
});

test("other methods, malformed requests and oversized batches are refused", () => {
  assert.deepEqual(checkRpcBody(call("requestAirdrop")), { ok: false, status: 403, error: "Method requestAirdrop is not available through this proxy." });
  const das = checkRpcBody([call("getAccountInfo"), call("getAssetsByOwner")]);
  assert.equal(das.ok, false);
  assert.equal(checkRpcBody({ id: 1 }).ok, false);
  assert.equal(checkRpcBody("getAccountInfo").ok, false);
  assert.equal(checkRpcBody([]).ok, false);
  assert.equal(checkRpcBody(Array.from({ length: MAX_BATCH + 1 }, () => call("getSlot"))).ok, false);
});

test("only same-origin browser requests pass", () => {
  assert.ok(sameOrigin("https://pm-amm-resolver.vercel.app", "pm-amm-resolver.vercel.app"));
  assert.ok(sameOrigin("http://localhost:3311", "localhost:3311"));
  assert.ok(sameOrigin(null, "pm-amm-resolver.vercel.app"));
  assert.ok(!sameOrigin("https://evil.example", "pm-amm-resolver.vercel.app"));
  assert.ok(!sameOrigin("not a url", "pm-amm-resolver.vercel.app"));
});
