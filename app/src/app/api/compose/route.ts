/**
 * POST /api/compose { question } -> a market draft for the create form, a clarifying question, or a
 * reason it is unsupported. GET -> { enabled }: the form hides the box when no API key is set.
 */
import Anthropic from "@anthropic-ai/sdk";
import { MAX_CONTEXT_CHARS, MAX_QUESTION_CHARS, RateLimiter, handleCompose } from "@/lib/resolver/compose";

export const runtime = "nodejs";

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;
/** 5 drafts at once, then one every 12 s, per IP and instance. */
const limiter = new RateLimiter(5, 1 / 12);

export function GET() {
  return Response.json({ enabled: client !== null, maxChars: MAX_QUESTION_CHARS });
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 4 * (2 * MAX_QUESTION_CHARS + MAX_CONTEXT_CHARS)) return Response.json({ error: "Request too large." }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return Response.json({ error: "Expected JSON." }, { status: 400 });
  }
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const out = await handleCompose(body, ip, { client, limiter, nowMs: Date.now() });
  return Response.json(out.body, { status: out.status });
}
