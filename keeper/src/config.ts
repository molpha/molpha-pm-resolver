import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

if (existsSync(".env")) process.loadEnvFile(".env");

function str(name: string, fallback: string): string {
  const raw = process.env[name]?.trim();
  return raw ? raw : fallback;
}

function num(name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be a number in ${min}..${max}, got "${raw}"`);
  }
  return value;
}

export function expandHome(path: string): string {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
}

/** USDC has 6 decimals on every cluster Molpha runs on. */
export const usdcAtomic = (usdc: number): bigint => BigInt(Math.round(usdc * 1e6));
export const formatUsdc = (atomic: bigint): string => (Number(atomic) / 1e6).toFixed(6).replace(/\.?0+$/, "");

export function loadConfig() {
  const keypair = process.env.KEYPAIR_PATH?.trim();
  return {
    rpcUrl: str("SOLANA_RPC_URL", "https://api.devnet.solana.com"),
    gatewayUrl: str("GATEWAY_URL", "https://gateway.molpha.io").replace(/\/$/, ""),
    /** Cranker and x402 payer: pays the resolve fee in SOL and each round in USDC. Read, never printed. */
    keypairPath: keypair ? expandHome(keypair) : null,
    /** Overrides the address in `idl/molpha_resolver.json` (a redeploy under another key). */
    resolverProgramId: process.env.RESOLVER_PROGRAM_ID?.trim() || null,
    statePath: expandHome(str("KEEPER_STATE", ".keeper-state.json")),
    pollSecs: num("POLL_SECS", 30, 5, 3600),
    /** Paying needs CONFIRM_SPEND=1; without it the keeper previews and reports what it would pay. */
    confirmSpend: process.env.CONFIRM_SPEND === "1",
    maxRoundUsdc: usdcAtomic(num("MAX_ROUND_USDC", 0.2, 0)),
    /** Paid rounds per market before the keeper gives up on it (a source that keeps failing). */
    maxRoundsPerMarket: Math.floor(num("MAX_ROUNDS_PER_MARKET", 2, 0, 100)),
    /** Total USDC this process may spend before it stops paying. */
    maxSpendUsdc: usdcAtomic(num("MAX_SPEND_USDC", 1, 0)),
    computeUnitLimit: Math.floor(num("CU_LIMIT", 250_000, 50_000, 1_400_000)),
    computeUnitPriceMicroLamports: Math.floor(num("CU_PRICE_MICROLAMPORTS", 1_000, 0)),
    /** Every RPC request is aborted after this (a hung request must not hold a closing window). */
    fetchTimeoutMs: Math.floor(num("FETCH_TIMEOUT_MS", 20_000, 1_000, 300_000)),
  };
}

export type Config = ReturnType<typeof loadConfig>;

/** The RPC host only: an RPC URL may carry an API key. */
export function rpcHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "(invalid URL)";
  }
}
