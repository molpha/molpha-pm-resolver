/**
 * Environment, read once. The names are `@molpha/mcp`'s where they mean the same thing, so one environment
 * can configure both servers.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { web3 } from "@anchor-lang/core";
import { MOLPHA_PROGRAM_ID, RESOLVER_PROGRAM_ID } from "@molpha/pm-markets";
import { DEFAULT_GATEWAY_ENDPOINT } from "@molpha/sdk";

/** The devnet mock USDC the resolver's demo markets use (6 decimals). */
export const DEVNET_COLLATERAL_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const DEFAULT_SOLANA_RPC = "https://api.devnet.solana.com";

export interface Config {
  solanaRpc: string;
  gatewayUrl: string;
  /** The Molpha program: x402 pricing and the registry. */
  molphaProgram: web3.PublicKey;
  resolverProgram: web3.PublicKey;
  collateralMint: web3.PublicKey;
  /** Both market program ids came from the environment: the devnet check is skipped. */
  explicitDeployment: boolean;
  /** The local signer's 64-byte secret key, or undefined (write tools then return unsigned transactions). */
  ownerSecretKey?: Uint8Array;
  /** MOLPHA_DRY_RUN: every write tool only builds and simulates. */
  dryRunLocked: boolean;
  /** Caps, 6-decimal USDC atomic units. */
  maxTradeAtomic: bigint;
  maxLiquidityAtomic: bigint;
  maxCreatesPerDay: number;
  maxRoundPriceAtomic: bigint;
  maxRoundSpendPerDayAtomic: bigint;
}

const text = (v: string | undefined) => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** A decimal USDC amount (at most 6 decimals) in atomic units, or the default. */
export function parseUsdcAtomic(value: string | undefined, fallback: bigint, name = "amount"): bigint {
  if (value === undefined) return fallback;
  const m = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!m) throw new Error(`${name} must be a USDC amount such as "25" or "0.5"`);
  return BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0") || "0");
}

/**
 * MOLPHA_DRY_RUN fails safe: unset is live, a recognised "off" value is live, and anything else (a typo,
 * `True`, `yes`) locks to dry run instead of silently going live.
 */
export function parseDryRun(value: string | undefined): boolean {
  if (value === undefined) return false;
  return !["0", "false", "no", "off"].includes(value.trim().toLowerCase());
}

/** OWNER_KEYPAIR: a keypair file path, or an inline JSON secret-key array. The key is never printed. */
export function readOwnerKey(value: string): Uint8Array {
  const json = value.trim().startsWith("[") ? value : readFileSync(isAbsolute(value) ? value : resolve(process.cwd(), value), "utf8");
  let bytes: unknown;
  try {
    bytes = JSON.parse(json);
  } catch {
    throw new Error("OWNER_KEYPAIR must be a keypair file or a JSON array of 64 numbers");
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
    throw new Error("OWNER_KEYPAIR must hold a 64-byte secret key");
  }
  return Uint8Array.from(bytes as number[]);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const program = text(env.MOLPHA_MARKETS_RESOLVER_PROGRAM);
  const mint = text(env.MOLPHA_MARKETS_COLLATERAL_MINT);
  const creates = text(env.MOLPHA_MARKET_MAX_CREATES_PER_DAY);
  const maxCreatesPerDay = creates ? Number(creates) : 5;
  if (!Number.isInteger(maxCreatesPerDay) || maxCreatesPerDay < 0) throw new Error("MOLPHA_MARKET_MAX_CREATES_PER_DAY must be a whole number");
  const owner = text(env.OWNER_KEYPAIR ?? env.AGENT_KEYPAIR);
  const gateways = (text(env.GATEWAY_ENDPOINTS) ?? DEFAULT_GATEWAY_ENDPOINT).split(",").map((s) => s.trim()).filter(Boolean);
  return {
    solanaRpc: text(env.SOLANA_RPC) ?? DEFAULT_SOLANA_RPC,
    gatewayUrl: (gateways[0] ?? DEFAULT_GATEWAY_ENDPOINT).replace(/\/+$/, ""),
    molphaProgram: new web3.PublicKey(text(env.MOLPHA_PROGRAM_ID) ?? MOLPHA_PROGRAM_ID.toBase58()),
    resolverProgram: program ? new web3.PublicKey(program) : RESOLVER_PROGRAM_ID,
    collateralMint: new web3.PublicKey(mint ?? DEVNET_COLLATERAL_MINT),
    explicitDeployment: Boolean(program && mint),
    ...(owner ? { ownerSecretKey: readOwnerKey(owner) } : {}),
    dryRunLocked: parseDryRun(text(env.MOLPHA_DRY_RUN)),
    maxTradeAtomic: parseUsdcAtomic(text(env.MOLPHA_MARKET_MAX_TRADE_USDC), 25_000_000n, "MOLPHA_MARKET_MAX_TRADE_USDC"),
    maxLiquidityAtomic: parseUsdcAtomic(text(env.MOLPHA_MARKET_MAX_LIQUIDITY_USDC), 100_000_000n, "MOLPHA_MARKET_MAX_LIQUIDITY_USDC"),
    maxCreatesPerDay,
    maxRoundPriceAtomic: parseUsdcAtomic(text(env.MOLPHA_X402_MAX_PRICE_USDC), 1_000_000n, "MOLPHA_X402_MAX_PRICE_USDC"),
    maxRoundSpendPerDayAtomic: parseUsdcAtomic(text(env.MOLPHA_X402_MAX_SPEND_PER_DAY_USDC), 10_000_000n, "MOLPHA_X402_MAX_SPEND_PER_DAY_USDC"),
  };
}
