import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  COMPOSE_LIMIT_DEFAULTS,
  COMPOSE_MODEL,
  DailyCap,
  RateLimiter,
  composeLimitsFromEnv,
  composeOriginAllowed,
  draftFromModel,
  handleCompose,
  type ComposeClient,
} from "./compose";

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

const deps = (client: ComposeClient | null) => ({ client, limiter: new RateLimiter(5, 0), daily: new DailyCap(100, 100), nowMs: NOW });
const market = { kind: "market", template: "hl.candle.close@1", coin: "SOL", interval: "1h", closesAt: "2026-12-05T18:00:00Z", op: "gt", threshold: "63", note: "" };

test("a market draft: parameters only, candle start from the close", async () => {
  const { client, calls } = stubClient(market);
  const out = await handleCompose({ question: "Will SOL close above 63 at 18:00 UTC?" }, "ip", deps(client));
  assert.equal(out.status, 200);
  assert.deepEqual(out.body, {
    kind: "market",
    draft: { params: { template: "hl.candle.close@1", coin: "SOL", interval: "1h", candleStartMs: Date.UTC(2026, 11, 5, 17) }, op: "gt", threshold: "63", note: null },
  });
  const req = calls[0]!;
  assert.equal(req.model, "claude-haiku-5-5");
  assert.equal(req.model, COMPOSE_MODEL);
  assert.equal((req as { fallbacks?: unknown }).fallbacks, undefined); // Haiku 5.5 has no server-side fallback
  assert.equal((req as { betas?: unknown }).betas, undefined);
  assert.equal(req.output_config?.format?.type, "json_schema");
  assert.equal(req.tools, undefined); // no tools reach the model
  assert.match(JSON.stringify(req.messages), /<question>\\nWill SOL close above 63/);
});

test("a clarifying question and an unsupported topic pass through", async () => {
  const q = await handleCompose({ question: "SOL above 63 by Friday?" }, "ip", deps(stubClient({ kind: "question", ask: "Friday at what time (UTC)?", template: "hl.candle.close@1" }).client));
  assert.deepEqual(q.body, { kind: "question", ask: "Friday at what time (UTC)?", template: "hl.candle.close@1" });
  const none = await handleCompose({ question: "x" }, "ip", deps(stubClient({ kind: "question", ask: "Which one?", template: "none" }).client));
  assert.equal((none.body as { template: unknown }).template, null);
  const u = await handleCompose({ question: "Will SOL touch 80?" }, "ip", deps(stubClient({ kind: "unsupported", reason: "Touches are not a data point.", suggestion: "Will SOL's daily close be at or above 80 on Dec 11?" }).client));
  assert.deepEqual(u.body, { kind: "unsupported", reason: "Touches are not a data point.", suggestion: "Will SOL's daily close be at or above 80 on Dec 11?" });
  const e = await handleCompose({ question: "Who wins?" }, "ip", deps(stubClient({ kind: "unsupported", reason: "Elections are out.", suggestion: "" }).client));
  assert.equal((e.body as { suggestion: unknown }).suggestion, null);
});

test("buildSpec rejects what the model gets wrong: off-grid, too soon, too far, bad threshold", () => {
  const off = draftFromModel({ ...market, interval: "4h", closesAt: "2026-12-05T18:00:00Z" }, NOW);
  assert.equal(off.kind, "unsupported");
  assert.match((off as { reason: string }).reason, /grid/);
  const soon = draftFromModel({ ...market, closesAt: "2026-12-05T15:00:00Z" }, NOW);
  assert.match((soon as { reason: string }).reason, /at least 10 minutes from now/);
  const far = draftFromModel({ ...market, closesAt: "2027-02-01T00:00:00Z" }, NOW);
  assert.match((far as { reason: string }).reason, /within 30 days/);
  const thr = draftFromModel({ ...market, threshold: "63.123456" }, NOW);
  assert.match((thr as { reason: string }).reason, /4 decimals/);
  assert.equal(draftFromModel({ ...market, coin: "DOGE" }, NOW).kind, "unsupported");
  assert.equal(draftFromModel({ ...market, template: "oracle.anything@1" }, NOW).kind, "unsupported");
});

test("macro and rates drafts: checked against the calendars, threshold at the template's decimals", () => {
  const cpi = { kind: "market", template: "bls.cpiYoy@1", month: "2026-11", op: "gte", threshold: "3.1", note: "Read 3.1% as 3.1." };
  assert.deepEqual(draftFromModel(cpi, NOW), { kind: "market", draft: { params: { template: "bls.cpiYoy@1", month: "2026-11" }, op: "gte", threshold: "3.1", note: "Read 3.1% as 3.1." } });
  assert.match((draftFromModel({ ...cpi, threshold: "3.15" }, NOW) as { reason: string }).reason, /at most 1 decimals/);
  // October's CPI came out 2026-11-10: trading on it is over.
  assert.match((draftFromModel({ ...cpi, month: "2026-10" }, NOW) as { reason: string }).reason, /trading would close at 2026-11-10/);
  const fed = { kind: "market", template: "fed.target@1", meeting: "2026-12-09", bound: "upper", op: "lt", threshold: "3.75" };
  assert.equal(draftFromModel(fed, NOW).kind, "market");
  assert.match((draftFromModel({ ...fed, meeting: "2026-12-10" }, NOW) as { reason: string }).reason, /not the last day of a scheduled FOMC meeting/);
  const tsy = { kind: "market", template: "treasury.yield@1", tenor: "10Y", date: "2026-12-07", op: "gt", threshold: "4.2" };
  assert.equal(draftFromModel(tsy, NOW).kind, "market");
  assert.match((draftFromModel({ ...tsy, date: "2026-12-06" }, NOW) as { reason: string }).reason, /weekend/);
  const fund = { kind: "market", template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00", op: "lt", threshold: "0" };
  assert.deepEqual(draftFromModel(fund, NOW), { kind: "market", draft: { params: { template: "hl.funding@1", coin: "BTC", hour: "2026-12-06T00" }, op: "lt", threshold: "0", note: null } });
  assert.equal(draftFromModel({ ...fund, coin: "DOGE" }, NOW).kind, "unsupported");
});

test("the schema is one flat object (small grammar, no union types): every field required, a draft with empty fields parses", async () => {
  const { COMPOSE_SCHEMA, COMPOSE_SYSTEM } = await import("./compose");
  const { TEMPLATE_IDS, FOMC_MEETINGS } = await import("./catalog/rules");
  assert.equal("anyOf" in COMPOSE_SCHEMA, false);
  assert.deepEqual([...COMPOSE_SCHEMA.required].sort(), Object.keys(COMPOSE_SCHEMA.properties).sort());
  assert.deepEqual([...COMPOSE_SCHEMA.properties.template.enum].sort(), [...TEMPLATE_IDS, "none"].sort());
  // The API refuses more than 16 union-typed (nullable / anyOf) fields: use none.
  for (const [k, v] of Object.entries(COMPOSE_SCHEMA.properties)) assert.ok(!Array.isArray((v as { type?: unknown }).type) && !("anyOf" in v), `${k} is a union`);
  // The grammar grows with fields and branches: keep it flat and small.
  assert.ok(Object.keys(COMPOSE_SCHEMA.properties).length <= 24);
  assert.ok(JSON.stringify(COMPOSE_SCHEMA).length < 4000, `schema ${JSON.stringify(COMPOSE_SCHEMA).length} B`);
  for (const m of FOMC_MEETINGS) assert.ok(COMPOSE_SYSTEM.includes(m));

  // What the model returns under this schema: every field present, unused ones empty.
  const nulls = Object.fromEntries(Object.keys(COMPOSE_SCHEMA.properties).map((k) => [k, ""]));
  const supply = { ...nulls, kind: "market", template: "token.supply@1", chain: "solana", token: "USDC", hour: "2026-12-06T00", op: "gt", threshold: "8200000000" };
  assert.deepEqual(draftFromModel(supply, NOW), {
    kind: "market",
    draft: { params: { template: "token.supply@1", chain: "solana", token: "USDC", hour: "2026-12-06T00" }, op: "gt", threshold: "8200000000", note: null },
  });
  const candle = { ...nulls, kind: "market", template: "hl.candle.close@1", coin: "SOL", interval: "1h", closesAt: "2026-12-05T18:00:00Z", op: "gt", threshold: "63", note: "UTC." };
  assert.deepEqual(draftFromModel(candle, NOW), {
    kind: "market",
    draft: { params: { template: "hl.candle.close@1", coin: "SOL", interval: "1h", candleStartMs: Date.UTC(2026, 11, 5, 17) }, op: "gt", threshold: "63", note: "UTC." },
  });
  assert.deepEqual(draftFromModel({ ...nulls, kind: "question", template: "none", ask: "Which coin?" }, NOW), { kind: "question", ask: "Which coin?", template: null });
  assert.deepEqual(draftFromModel({ ...nulls, kind: "unsupported", template: "none", reason: "Only SOL, BTC, ETH." }, NOW), { kind: "unsupported", reason: "Only SOL, BTC, ETH.", suggestion: null });
  // A parameter of another template left set is ignored, not passed on.
  assert.equal(draftFromModel({ ...supply, coin: "SOL", tenor: "10Y" }, NOW).kind, "market");
  assert.equal(draftFromModel({ ...supply, op: "" }, NOW).kind, "unsupported");
  assert.equal(draftFromModel({ ...supply, op: null }, NOW).kind, "unsupported");
});

test("no API key: 503; empty, oversized, rate-limited", async () => {
  assert.equal((await handleCompose({ question: "x" }, "ip", deps(null))).status, 503);
  const { client } = stubClient(market);
  assert.equal((await handleCompose({ question: " " }, "ip", deps(client))).status, 400);
  assert.equal((await handleCompose({ question: "x".repeat(301) }, "ip", deps(client))).status, 413);
  const d = { client, limiter: new RateLimiter(1, 0), daily: new DailyCap(100, 100), nowMs: NOW };
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 200);
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 429);
  assert.equal((await handleCompose({ question: "a" }, "other-ip", d)).status, 200);
});

test("a follow-up carries the previous turn as data; bad or oversized context is refused", async () => {
  const { client, calls } = stubClient(market);
  const ok = await handleCompose({ question: "make it 64", context: { question: "SOL above 63 at 18:00?", reply: "SOL 1h close above 63" } }, "ip", deps(client));
  assert.equal(ok.status, 200);
  const turn = JSON.stringify(calls[0]!.messages);
  assert.match(turn, /<previous_question>\\nSOL above 63 at 18:00\?/);
  assert.match(turn, /<previous_reply>\\nSOL 1h close above 63/);
  assert.match(turn, /<question>\\nmake it 64/);
  assert.equal((await handleCompose({ question: "a", context: { question: 1 } }, "ip", deps(client))).status, 400);
  assert.equal((await handleCompose({ question: "a", context: { question: "q", reply: "r".repeat(601) } }, "ip", deps(client))).status, 413);
});

test("refusal, truncation and unreadable output become unsupported", async () => {
  for (const [reply, stop] of [[market, "refusal"], [market, "max_tokens"], ["not json", "end_turn"]] as const) {
    const out = await handleCompose({ question: "q" }, "ip", deps(stubClient(reply, stop).client));
    assert.equal((out.body as { kind: string }).kind, "unsupported");
  }
});

test("daily caps: per IP, then in total; a new UTC day resets both", async () => {
  const { client, calls } = stubClient(market);
  const d = { client, limiter: new RateLimiter(100, 0), daily: new DailyCap(3, 2), nowMs: NOW };
  const ask = (ip: string, nowMs = NOW) => handleCompose({ question: "a" }, ip, { ...d, nowMs });
  assert.equal((await ask("a")).status, 200);
  assert.equal((await ask("a")).status, 200);
  const perIp = await ask("a");
  assert.equal(perIp.status, 429);
  assert.match((perIp.body as { error: string }).error, /today's drafts/);
  assert.equal((await ask("b")).status, 200);
  const total = await ask("c");
  assert.equal(total.status, 503);
  assert.match((total.body as { error: string }).error, /paused for today/);
  assert.equal(calls.length, 3); // refused drafts never reach the model
  const tomorrow = Date.UTC(2026, 11, 6, 0, 0, 1);
  assert.equal((await ask("a", tomorrow)).status, 200);
  assert.equal((await ask("c", tomorrow)).status, 200);
});

test("a rate-limited or invalid request does not use the daily allowance", async () => {
  const { client } = stubClient(market);
  const daily = new DailyCap(2, 2);
  const d = { client, limiter: new RateLimiter(1, 0), daily, nowMs: NOW };
  assert.equal((await handleCompose({ question: " " }, "ip", d)).status, 400);
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 200);
  assert.equal((await handleCompose({ question: "a" }, "ip", d)).status, 429); // the burst limit, not the day
  assert.equal(daily.take("other", NOW), "ok");
  assert.equal(daily.take("third", NOW), "total");
});

test("max_tokens comes from the limits", async () => {
  const { client, calls } = stubClient(market);
  await handleCompose({ question: "a" }, "ip", { ...deps(client), maxTokens: 700 });
  assert.equal(calls[0]!.max_tokens, 700);
  await handleCompose({ question: "a" }, "ip", deps(client));
  assert.equal(calls[1]!.max_tokens, COMPOSE_LIMIT_DEFAULTS.maxTokens);
});

test("limits from env: integers in range, else the default", () => {
  assert.deepEqual(composeLimitsFromEnv({}), { ...COMPOSE_LIMIT_DEFAULTS });
  assert.deepEqual(composeLimitsFromEnv({ COMPOSE_DAILY_LIMIT: " 50 ", COMPOSE_DAILY_LIMIT_PER_IP: "0", COMPOSE_MAX_TOKENS: "1024" }), {
    dailyTotal: 50,
    dailyPerIp: 0,
    maxTokens: 1024,
  });
  const bad = composeLimitsFromEnv({ COMPOSE_DAILY_LIMIT: "-1", COMPOSE_DAILY_LIMIT_PER_IP: "1.5", COMPOSE_MAX_TOKENS: "100" });
  assert.deepEqual(bad, { ...COMPOSE_LIMIT_DEFAULTS });
  assert.equal(composeLimitsFromEnv({ COMPOSE_MAX_TOKENS: "lots" }).maxTokens, COMPOSE_LIMIT_DEFAULTS.maxTokens);
});

test("only this site's pages may draft: Origin required and naming the host", () => {
  assert.equal(composeOriginAllowed("https://app.example.com", "app.example.com"), true);
  assert.equal(composeOriginAllowed("http://localhost:3313", "localhost:3313"), true);
  assert.equal(composeOriginAllowed(null, "app.example.com"), false); // curl, server code
  assert.equal(composeOriginAllowed("https://evil.example", "app.example.com"), false);
  assert.equal(composeOriginAllowed("https://app.example.com.evil.example", "app.example.com"), false);
  assert.equal(composeOriginAllowed("null", "app.example.com"), false); // sandboxed iframe, file://
  assert.equal(composeOriginAllowed("https://app.example.com", null), false);
});
