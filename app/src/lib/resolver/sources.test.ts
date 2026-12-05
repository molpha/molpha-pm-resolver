import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSource } from "./catalog/build";
import { hourSecs } from "./catalog/rules";
import { checkPinned, hlCandleClose } from "./sources";

const start = Date.UTC(2026, 11, 5, 17);
const src = hlCandleClose("SOL", "1h", start);
const close = (start + 3_600_000) / 1000;
const ok = { preimage: src.bytes, endTs: close, valueKind: "int256", voidValues: [] as Uint8Array[], observeAfter: close + 60, observeBefore: 0 };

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

test("checkPinned: open interest is pinned by the template's window at its hour, and only by it", () => {
  const at = hourSecs("2026-12-10T18");
  const oi = buildSource({ template: "hl.openInterest@1", coin: "SOL", hour: "2026-12-10T18" });
  const b = { preimage: oi.bytes, endTs: at - 60, valueKind: "int256", voidValues: [] as Uint8Array[], observeAfter: at, observeBefore: at + 120 };
  const pin = checkPinned(b);
  assert.deepEqual([pin.pinned, pin.issues, pin.match?.params], [true, [], { template: "hl.openInterest@1", coin: "SOL", hour: "2026-12-10T18" }]);
  assert.match(checkPinned({ ...b, observeBefore: 0 }).issues.join(" "), /no closing window/);
  assert.equal(checkPinned({ ...b, observeBefore: at + 600 }).pinned, false);
  assert.equal(checkPinned({ ...ok, observeBefore: ok.observeAfter + 120 }).pinned, false, "a dated template takes no window");
});
