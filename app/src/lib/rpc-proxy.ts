/**
 * The checks `/api/rpc` runs before it forwards a JSON-RPC request to the server's Solana RPC (a
 * Helius URL whose API key must stay on the server). Only the methods a dapp needs pass: reads, a
 * simulation, and sending a signed transaction. Nothing here touches the network.
 */

/** Standard Solana JSON-RPC methods the app, Anchor and wallet adapters call. */
export const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "getAccountInfo",
  "getBalance",
  "getBlockHeight",
  "getBlockTime",
  "getEpochInfo",
  "getFeeForMessage",
  "getGenesisHash",
  "getHealth",
  "getLatestBlockhash",
  "getMinimumBalanceForRentExemption",
  "getMultipleAccounts",
  "getParsedAccountInfo",
  "getParsedTransaction",
  "getProgramAccounts",
  "getRecentPrioritizationFees",
  "getSignatureStatuses",
  "getSignaturesForAddress",
  "getSlot",
  "getTokenAccountBalance",
  "getTokenAccountsByOwner",
  "getTokenSupply",
  "getTransaction",
  "getVersion",
  "isBlockhashValid",
  "sendTransaction",
  "simulateTransaction",
]);

/** Requests in one batch. */
export const MAX_BATCH = 20;
/** Request body bytes: a v1 transaction is under 4 KiB, base64 about 5.5 KiB. */
export const MAX_BODY_BYTES = 64 * 1024;

export type RpcCheck = { ok: true } | { ok: false; status: number; error: string };

/** Accepts one JSON-RPC request or a batch, each calling an allowed method. */
export function checkRpcBody(body: unknown): RpcCheck {
  const calls = Array.isArray(body) ? body : [body];
  if (calls.length === 0 || calls.length > MAX_BATCH) return { ok: false, status: 400, error: `A batch holds 1 to ${MAX_BATCH} requests.` };
  for (const call of calls) {
    const method = typeof call === "object" && call !== null ? (call as { method?: unknown }).method : undefined;
    if (typeof method !== "string") return { ok: false, status: 400, error: "Expected a JSON-RPC request." };
    if (!ALLOWED_METHODS.has(method)) return { ok: false, status: 403, error: `Method ${method} is not available through this proxy.` };
  }
  return { ok: true };
}

/**
 * A browser request from another site is refused, so other pages cannot spend the key. Requests
 * without an Origin (curl, server code) pass: the method list and rate limit bound them.
 */
export function sameOrigin(origin: string | null, host: string | null): boolean {
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}
