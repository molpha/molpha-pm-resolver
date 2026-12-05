import assert from "node:assert/strict";
import { test } from "node:test";
import { BN, web3 } from "@anchor-lang/core";
import { buildSource } from "./catalog/build";
import { hourSecs } from "./catalog/rules";
import { defaultName } from "./create";
import { BINDING_LEGACY_PREFIX, decodeBinding, isLegacyBinding, resolverCoder } from "./programs";

test("decodeBinding reads plain Uint8Array account data, in the current layout and the one before observe_before", async () => {
  const src = buildSource({ template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-10T18" });
  const at = hourSecs("2026-12-10T18");
  const current = await resolverCoder.encode("Binding", {
    market: web3.Keypair.generate().publicKey,
    creator: web3.Keypair.generate().publicKey,
    source_id: Array.from(src.id),
    market_id: new BN(5),
    end_ts: new BN(at - 60),
    value_kind: { Int256: {} },
    rule_op: { Gt: {} },
    rule_threshold: Array(32).fill(0),
    min_signatures: 3,
    observe_after: new BN(at),
    fallback_resolver: web3.Keypair.generate().publicKey,
    fallback_after: new BN(at + 86_400),
    status: { Live: {} },
    bump: 255,
    auth_bump: 254,
    observe_before: new BN(at + 120),
    void_values: [Array(32).fill(9)],
    source_preimage: Buffer.from(src.bytes),
  });
  const addr = web3.Keypair.generate().publicKey;
  // Browser RPC clients hand over Uint8Array, not Buffer: Anchor's Borsh layouts need Buffer methods.
  const now = decodeBinding(addr, Uint8Array.from(current));
  assert.equal(now.legacy, false);
  assert.equal(now.observeBefore, at + 120);

  const old = Uint8Array.from(Buffer.concat([current.subarray(0, BINDING_LEGACY_PREFIX), current.subarray(BINDING_LEGACY_PREFIX + 8)]));
  assert.equal(isLegacyBinding(old), true);
  const was = decodeBinding(addr, old);
  assert.equal(was.legacy, true);
  assert.equal(was.observeBefore, 0);
  assert.equal(was.observeAfter, at);
  assert.deepEqual(was.preimage, now.preimage);
  assert.deepEqual(was.voidValues, now.voidValues);
});

test("defaultName keeps the threshold within 64 bytes", () => {
  assert.equal(defaultName({ template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-05T17" }, "gt", "50750"), "BTC open interest above 50750 at 2026-12-05 17:00 UTC?");
  const long = defaultName({ template: "hl.openInterest@1", coin: "BTC", hour: "2026-12-05T17" }, "gte", "123456789.123456789012");
  assert.ok(new TextEncoder().encode(long).length <= 64 && long.includes("123456789.123456789012"));
});
