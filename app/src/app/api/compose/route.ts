/**
 * POST /api/compose { question } -> a market draft for the create form, a clarifying question, or a
 * reason it is unsupported. GET -> { enabled }: the form hides the box when no API key is set.
 *
 * Limits, all per serverless instance: 5 drafts at once then one every 12 s per IP, COMPOSE_DAILY_LIMIT_PER_IP
 * a day per IP, COMPOSE_DAILY_LIMIT a day in all, COMPOSE_MAX_TOKENS per draft. Only this app's pages may
 * call it. The hard ceiling is the spend limit set on the Anthropic key.
 */
import Anthropic from "@anthropic-ai/sdk";
import {
  DailyCap,
  MAX_CONTEXT_CHARS,
  MAX_QUESTION_CHARS,
  RateLimiter,
  composeLimitsFromEnv,
  composeOriginAllowed,
  handleCompose,
} from "@/lib/resolver/compose";

export const runtime = "nodejs";

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
const limits = composeLimitsFromEnv(process.env);
/** 5 drafts at once, then one every 12 s, per IP and instance. */
const limiter = new RateLimiter(5, 1 / 12);
const daily = new DailyCap(limits.dailyTotal, limits.dailyPerIp);

export function GET() {
  return Response.json({ enabled: client !== null, maxChars: MAX_QUESTION_CHARS });
}

export async function POST(req: Request) {
  if (!composeOriginAllowed(req.headers.get("origin"), req.headers.get("host"))) {
    return Response.json({ error: "Drafting is only available from this site." }, { status: 403 });
  }
  const raw = await req.text();
  if (raw.length > 4 * (2 * MAX_QUESTION_CHARS + MAX_CONTEXT_CHARS)) return Response.json({ error: "Request too large." }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Expected JSON." }, { status: 400 });
  }
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const out = await handleCompose(body, ip, { client, limiter, daily, nowMs: Date.now(), maxTokens: limits.maxTokens });
  return Response.json(out.body, { status: out.status });
}
