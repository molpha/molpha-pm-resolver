/**
 * POST /api/rpc: the browser's Solana JSON-RPC endpoint. It forwards allowed methods to
 * SOLANA_RPC_URL, a server-only secret (a Helius URL with its API key), so the key never reaches the
 * browser bundle. Without it, the public RPC of the cluster is used.
 */
import { RateLimiter } from "@/lib/resolver/compose";
import { MAX_BODY_BYTES, checkRpcBody, sameOrigin } from "@/lib/rpc-proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PUBLIC_RPC: Record<string, string> = {
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};
const upstream = process.env.SOLANA_RPC_URL?.trim() || PUBLIC_RPC[process.env.NEXT_PUBLIC_SOLANA_CLUSTER || "devnet"] || PUBLIC_RPC.devnet!;

/** 300 requests at once, then 30 a second, per IP and instance: the markets page alone sends ~150 on load. */
const limiter = new RateLimiter(300, 30);

const fail = (status: number, message: string) =>
  Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000 - status, message } }, { status });

export async function POST(req: Request) {
  if (!sameOrigin(req.headers.get("origin"), req.headers.get("host"))) return fail(403, "Cross-origin requests are not served.");
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  if (!limiter.take(ip)) return fail(429, "Too many RPC requests; slow down.");

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return fail(413, "Request too large.");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail(400, "Expected JSON.");
  }
  const check = checkRpcBody(body);
  if (!check.ok) return fail(check.status, check.error);

  try {
    const res = await fetch(upstream, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
      signal: AbortSignal.timeout(30_000),
      cache: "no-store",
    });
    return new Response(res.body, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json" } });
  } catch (e) {
    // Never echo the upstream URL: it carries the API key.
    const timeout = e instanceof Error && e.name === "TimeoutError";
    return fail(502, timeout ? "The Solana RPC did not answer in time." : "The Solana RPC could not be reached.");
  }
}
