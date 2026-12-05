import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPinned, hlCandleClose } from "./sources";

const start = Date.UTC(2026, 11, 5, 17);
const src = hlCandleClose("SOL", "1h", start);
const close = (start + 3_600_000) / 1000;
const ok = { preimage: src.bytes, endTs: close, valueKind: "int256", voidValues: [] as Uint8Array[] };

test("checkPinned: a re-derived HL candle source is pinned", () => {
  const pin = checkPinned(ok);
  assert.deepEqual([pin.pinned, pin.issues, pin.match?.template], [true, [], "hl.candle.close@1"]);
});

test("checkPinned: changed bytes, late trading, wrong kind and void values are unvetted", () => {
  const edited = Uint8Array.from(src.bytes);
  edited[edited.length - 2] ^= 1;
  assert.equal(checkPinned({ ...ok, preimage: edited }).pinned, false);
  assert.equal(checkPinned({ ...ok, preimage: new TextEncoder().encode('{"v":"1"}') }).pinned, false);
  assert.match(checkPinned({ ...ok, endTs: close + 1 }).issues[0]!, /outcome is known while trading is open/);
  assert.equal(checkPinned({ ...ok, valueKind: "word" }).pinned, false);
  assert.equal(checkPinned({ ...ok, voidValues: [new Uint8Array(32)] }).pinned, false);
});
