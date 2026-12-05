import assert from "node:assert/strict";
import { test } from "node:test";
import { bytesToHex, defineSource, jsonPriceSource, parseCanonicalSource, sx } from "@molpha/sdk";
import { hlRounds } from "./test-fixtures.js";
import { checkBinding, HL_CANDLE_CLOSE, HL_INTERVAL_MS, hlCandleClose, recognizeSource, type HlInterval } from "./templates.js";

const H = 3_600_000;
const START = 1_796_382_000_000; // 2026-12-04 11:00 UTC

test("the template reproduces the source the live HL rounds signed", () => {
  const hl = hlRounds();
  const src = hlCandleClose("SOL", "1m", hl.candleStartMs);
  assert.equal(src.canonical, hl.canonical);
  assert.equal(bytesToHex(src.id), hl.sourceId.replace(/^0x/, ""));
});

test("recognizeSource round-trips every interval and a few coins", () => {
  for (const interval of Object.keys(HL_INTERVAL_MS) as HlInterval[]) {
    for (const coin of ["SOL", "BTC", "kPEPE"]) {
      const len = HL_INTERVAL_MS[interval];
      const start = Math.floor(START / len) * len;
      const m = recognizeSource(hlCandleClose(coin, interval, start).bytes);
      assert.deepEqual(m, {
        template: HL_CANDLE_CLOSE,
        params: { template: HL_CANDLE_CLOSE, coin, interval, candleStartMs: start },
        closesAt: (start + len) / 1000,
        readyAt: (start + len) / 1000 + 60,
        decimals: 4,
      });
    }
  }
});

/** The HL source with its request body replaced: same shape, different window or fields. */
function withBody(req: Record<string, unknown>, assertTs = String((START + H) / 1000)) {
  return defineSource({
    inputs: {
      r: sx.httpInput({
        url: "https://api.hyperliquid.xyz/info",
        method: "POST",
        body: { contentType: "application/json", text: JSON.stringify({ type: "candleSnapshot", req }) },
        decode: sx.jsonDecode({ n: "$.length()", coin: "$[0].s", interval: "$[0].i", close: "$[0].c" }),
      }),
    },
    assert: [
      sx.eq(sx.ref("r.n"), sx.cst("1")),
      sx.eq(sx.ref("r.coin"), sx.strLit("SOL")),
      sx.eq(sx.ref("r.interval"), sx.strLit("1h")),
      sx.gte(sx.ref("$ts"), sx.cst(assertTs)),
    ],
    transform: sx.rescale(sx.num(sx.ref("r.close")), { scale: 4 }),
    output: { type: "int256", decimals: 4 },
  });
}

test("a source that is not byte-identical to a template is not recognised", () => {
  const good = { coin: "SOL", interval: "1h", startTime: START, endTime: START + H - 1 };
  assert.ok(recognizeSource(withBody(good).bytes), "control: the hand-built twin is recognised");
  const cases: [string, Uint8Array][] = [
    ["window widened", withBody({ ...good, endTime: START + 2 * H - 1 }).bytes],
    ["no end time", withBody({ coin: "SOL", interval: "1h", startTime: START }).bytes],
    ["extra request field", withBody({ ...good, extra: 1 }).bytes],
    ["coin in body differs from the assert", withBody({ ...good, coin: "BTC" }).bytes],
    ["$ts assert before the close", withBody(good, String(START / 1000)).bytes],
    ["off the grid", withBody({ ...good, startTime: START + 1, endTime: START + H }).bytes],
    ["live price, no window", jsonPriceSource({ url: "https://api.example.com/sol", path: "$.price", decimals: 4 }).bytes],
    ["not a source", new TextEncoder().encode("{\"v\":\"1\"}")],
    ["not JSON", Uint8Array.of(1, 2, 3)],
  ];
  for (const [what, bytes] of cases) assert.equal(recognizeSource(bytes), null, what);
});

test("checkBinding: pinned only when trading stops by the close and the value fields are the template's", () => {
  const src = hlCandleClose("SOL", "1h", START);
  const closesAt = (START + H) / 1000;
  const b = { preimage: src.bytes, endTs: closesAt, valueKind: "int256" as const, voidValues: [] as Uint8Array[], observeAfter: 0, observeBefore: 0 };
  assert.equal(checkBinding(b).pinned, true);
  assert.equal(checkBinding({ ...b, endTs: closesAt - 600 }).pinned, true, "closing early is fine");
  const late = checkBinding({ ...b, endTs: closesAt + 1 });
  assert.equal(late.pinned, false);
  assert.match(late.issues[0]!, /outcome is known while trading is open/);
  assert.equal(checkBinding({ ...b, valueKind: "uint256" }).pinned, false);
  assert.equal(checkBinding({ ...b, voidValues: [new Uint8Array(32)] }).pinned, false);
  const live = jsonPriceSource({ url: "https://api.example.com/sol", path: "$.price", decimals: 4 });
  const unpinned = checkBinding({ ...b, preimage: live.bytes });
  assert.deepEqual([unpinned.pinned, unpinned.match], [false, null]);
});

test("the template refuses bad parameters", () => {
  assert.throws(() => hlCandleClose("SOL", "1h", START + 1), /not on the 1h grid/);
  assert.throws(() => hlCandleClose("@107", "1h", START), /not a Hyperliquid perp/);
  assert.throws(() => hlCandleClose("SOL", "2h" as HlInterval, START), /interval must be one of/);
  assert.equal(parseCanonicalSource(hlCandleClose("SOL", "1h", START).canonical).doc.output.type, "int256");
});
