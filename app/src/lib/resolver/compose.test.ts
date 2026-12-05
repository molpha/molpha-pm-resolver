import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import { COMPOSE_MODEL, RateLimiter, draftFromModel, handleCompose, type ComposeClient } from "./compose";

const NOW = Date.UTC(2026, 11, 5, 15, 7); // 15:07 UTC

function stubClient(reply: object | string, stop: Anthropic.Beta.BetaStopReason = "end_turn") {
  const calls: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const client: ComposeClient = {
    beta: {
      messages: {
        create: async (body) => {
          calls.push(body);
          const text = typeof reply === "string" ? reply : JSON.stringify(reply);
          return { stop_reason: stop, content: [{ type: "text", text }] } as unknown as Anthropic.Beta.BetaMessage;
        },
      },
    },
  };
  return { client, calls };
}

const deps = (client: ComposeClient | null) => ({ client, limiter: new RateLimiter(5, 0), nowMs: NOW });
const market = { kind: "market", coin: "SOL", interval: "1h", closesAt: "2026-12-05T18:00:00Z", op: "gt", threshold: "63" };

test("a market draft: parameters only, candle start from the close", async () => {
  const { client, calls } = stubClient(market);
  const out = await handleCompose({ question: "Will SOL close above 63 at 18:00 UTC?" }, "ip", deps(client));
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, {
    kind: "market",
    draft: { coin: "SOL", interval: "1h", candleStartMs: Date.UTC(2026, 11, 5, 17), op: "gt", threshold: "63" },
  });
  const req = calls[0]!;
  assert.equal(req.model, COMPOSE_MODEL);
  assert.equal(req.output_config?.format?.type, "json_schema");
  assert.equal(req.tools, undefined); // no tools reach the model
  assert.match(JSON.stringify(req.messages), /<question>\\nWill SOL close above 63/);
});

test("a clarifying question and an unsupported topic pass through", async () => {
  const q = await handleCompose({ question: "SOL above 63 by Friday?" }, "ip", deps(stubClient({ kind: "question", ask: "Friday at what time (UTC)?" }).client));
  assert.deepEqual(q.body, { kind: "question", ask: "Friday at what time (UTC)?" });
  const u = await handleCompose({ question: "Who wins the election?" }, "ip", deps(stubClient({ kind: "unsupported", reason: "Only SOL/BTC/ETH candle closes." }).client));
  assert.deepEqual(u.body, { kind: "unsupported", reason: "Only SOL/BTC/ETH candle closes." });
});

test("buildSpec rejects what the model gets wrong: off-grid, too soon, too far, bad threshold", () => {
  const off = draftFromModel({ ...market, interval: "4h", closesAt: "2026-12-05T18:00:00Z" }, NOW);
  assert.equal(off.kind, "unsupported");
  assert.match((off as { reason: string }).reason, /grid/);
  const soon = draftFromModel({ ...market, closesAt: "2026-12-05T15:00:00Z" }, NOW);
  assert.match((soon as { reason: string }).reason, /too soon/);
  const far = draftFromModel({ ...market, closesAt: "2027-02-01T00:00:00Z" }, NOW);
  assert.match((far as { reason: string }).reason, /30 days/);
  const thr = draftFromModel({ ...market, threshold: "63.123456" }, NOW);
  assert.match((thr as { reason: string }).reason, /4 decimals/);
  assert.equal(draftFromModel({ ...market, coin: "DOGE" }, NOW).kind, "unsupported");
});

test("no API key: 503; empty, oversized, rate-limited", async () => {
  assert.equal((await handleCompose({ question: "x" }, "ip", deps(null))).status, 503);
  const { client } = stubClient(market);
  assert.equal((await handleCompose({ question: " " }, "ip", deps(client))).status, 400);
  assert.equal((await handleCompose({ question: "x".repeat(301) }, "ip", deps(client))).status, 413);
  const d = { client, limiter: new RateLimiter(1, 0), nowMs: NOW };
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 200);
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 429);
  assert.equal((await handleCompose({ question: "a" }, "other-ip", d)).status, 200);
});

test("refusal, truncation and unreadable output become unsupported", async () => {
  for (const [reply, stop] of [[market, "refusal"], [market, "max_tokens"], ["not json", "end_turn"]] as const) {
    const out = await handleCompose({ question: "q" }, "ip", deps(stubClient(reply, stop).client));
    assert.equal((out.body as { kind: string }).kind, "unsupported");
  }
});
