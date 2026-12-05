/**
 * What every tool shares: the cluster connection, the optional local signer, the deployment check, the
 * pinning gate, caps, and signing and sending transactions the package built.
 *
 * Markets are only made from templates whose source fixes the data point in time (the candle's start is
 * inside the source document, so it is part of the source ID). The resolver program cannot see that: it
 * checks that the bound preimage hashes to the source ID, and that a round is signed after `observe_after`.
 * So every tool that trades, resolves or redeems re-derives the stored preimage from a template first and
 * refuses a market whose source is not one (`unpinned_market`).
 */
import { createHash } from "node:crypto";
import { web3, type Idl } from "@anchor-lang/core";
import {
  allSignaturesValid,
  clusterNetwork,
  decodeWire,
  keypairMessageSigner,
  MOLPHA_IDL,
  preflight,
  listMarkets,
  readMarket,
  readX402Pricing,
  signedWire,
  toBase64,
  type BindingView,
  type GatewayAttestation,
  type MarketAccount,
  type MarketSummary,
  type UnsignedTransaction,
  type X402Context,
} from "@molpha/pm-markets";
import { MolphaSDK, type MolphaSDKOptions } from "@molpha/sdk";
import { KeypairWallet } from "@molpha/sdk/utils";
import type { Config } from "./config.js";

/** Devnet's genesis hash: the default program ids are deployed there and nowhere else. */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const DEVNET_NETWORK = `solana:${DEVNET_GENESIS.slice(0, 32)}`;

/** An error with a stable `code` the tool result carries, and optional `details`. */
export class MarketError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export interface Context {
  config: Config;
  connection: web3.Connection;
  /** The local signer (OWNER_KEYPAIR), or undefined: write tools then return unsigned transactions. */
  signer?: web3.Keypair;
  /** Registry and gateway reads for x402 rounds. */
  sdk: X402Context["sdk"];
  /** Unix seconds; tests pin it. */
  now(): number;
  /** The market reader; tests swap it for a fixture. */
  readMarket: typeof readMarket;
  /** Every bound market (list_markets, duplicate checks); tests swap it too. */
  listMarkets: typeof listMarkets;
}

export function createContext(config: Config): Context {
  const connection = new web3.Connection(config.solanaRpc, "confirmed");
  const signer = config.ownerSecretKey ? web3.Keypair.fromSecretKey(config.ownerSecretKey) : undefined;
  // The SDK only reads here (registry, gateway info); without a signer it gets a throwaway wallet.
  const sdk = new MolphaSDK({
    connection,
    wallet: new KeypairWallet(signer ?? web3.Keypair.generate()),
    endpoints: config.gatewayUrl,
    programId: config.molphaProgram.toBase58(),
    idl: MOLPHA_IDL as unknown as Idl as NonNullable<MolphaSDKOptions["idl"]>,
  });
  return { config, connection, ...(signer ? { signer } : {}), sdk, now: () => Math.floor(Date.now() / 1000), readMarket, listMarkets };
}

export const x402Context = (ctx: Context): X402Context => ({
  connection: ctx.connection,
  gatewayUrl: ctx.config.gatewayUrl,
  programId: ctx.config.molphaProgram,
  sdk: ctx.sdk,
});

const checkedNetworks = new WeakMap<object, Promise<string>>();

/** The default program ids are devnet's: on another cluster both must be set, or every tool refuses. */
export async function checkDeployment(ctx: Context): Promise<void> {
  if (ctx.config.explicitDeployment) return;
  let network = checkedNetworks.get(ctx.connection);
  if (!network) {
    network = clusterNetwork(ctx.connection);
    checkedNetworks.set(ctx.connection, network);
  }
  if ((await network) !== DEVNET_NETWORK) {
    throw new MarketError(
      "markets_unavailable",
      "The default market deployment is on devnet, and SOLANA_RPC is on another cluster. Set MOLPHA_MARKETS_RESOLVER_PROGRAM and MOLPHA_MARKETS_COLLATERAL_MINT for this cluster, or point SOLANA_RPC at devnet.",
    );
  }
}

export const pubkey = (value: string, what: string): web3.PublicKey => {
  try {
    return new web3.PublicKey(value.trim());
  } catch {
    throw new MarketError("invalid_input", `${what} is not a Solana address`);
  }
};

export interface LoadedMarket {
  summary: MarketSummary;
  binding: BindingView;
  account: MarketAccount;
}

export async function loadMarket(ctx: Context, market: string): Promise<LoadedMarket> {
  const found = await ctx.readMarket(ctx.connection, ctx.config.resolverProgram, pubkey(market, "market"));
  if (!found) {
    throw new MarketError("market_not_found", `${market} is not a pm-AMM market bound to the Molpha resolver ${ctx.config.resolverProgram.toBase58()}`);
  }
  return found;
}

/** Trade, resolve and redeem only touch markets whose source re-derives from a template. */
export function requirePinned(m: LoadedMarket): void {
  if (!m.summary.pinned) {
    throw new MarketError(
      "unpinned_market",
      `Refusing market ${m.summary.market}: its settlement source is not pinned to a fixed data point (${m.summary.issues.join("; ")}). A cranker could pick the round that settles it.`,
      { issues: m.summary.issues },
    );
  }
}

/** Why a market cannot be resolved now, or null when a round signed now may settle it. */
export function notResolvable(m: LoadedMarket, nowSecs: number): string | null {
  if (m.summary.resolved) return `already resolved ${m.summary.winningSide?.toUpperCase()}`;
  if (nowSecs < m.summary.observeAfter) {
    return `a round must be signed at or after ${iso(m.summary.observeAfter)} (observe_after); it is ${iso(nowSecs)}`;
  }
  if (windowClosed(m, nowSecs)) {
    const fb = m.summary.fallbackResolver ? `the fallback resolver ${m.summary.fallbackResolver} may settle it from ${iso(m.summary.fallbackAfter)}` : "no fallback resolver is set";
    return `its closing window ended at ${iso(m.summary.observeBefore)} (observe_before) with no round submitted, so no new round can settle it (one signed by then still can, passed as attestation); otherwise only ${fb}`;
  }
  return null;
}

/** True when the market has a closing window and it has passed unresolved: no round can settle it now. */
export function windowClosed(m: LoadedMarket, nowSecs: number): boolean {
  return !m.summary.resolved && m.summary.observeBefore > 0 && nowSecs > m.summary.observeBefore;
}

/** `resolve`'s own checks on a signed round; refuses before anything is sent or paid twice. */
export function checkRound(m: LoadedMarket, a: GatewayAttestation, nowSecs: number): "yes" | "no" {
  const pf = preflight(m.binding, a, nowSecs);
  if (!pf.ok) throw new MarketError("round_not_usable", `The signed round cannot resolve this market: ${pf.reason}.`, { retry: pf.retry, attestation: a });
  return pf.side;
}

/** The quorum a resolving round must be bought at: the binding's minimum, at least the protocol's x402 minimum. */
export async function resolveQuorum(ctx: Context, m: LoadedMarket): Promise<number> {
  const pricing = await readX402Pricing(ctx.connection, ctx.config.molphaProgram);
  return Math.max(m.binding.minSignatures, pricing.minSigners);
}

export const iso = (secs: number) => new Date(secs * 1000).toISOString();

/** A mint's decimals (byte 44 of an SPL mint account). */
export async function mintDecimals(connection: web3.Connection, mint: web3.PublicKey): Promise<number> {
  const info = await connection.getAccountInfo(mint, "confirmed");
  if (!info || info.data.length < 45) throw new Error(`${mint.toBase58()} is not a token mint on this cluster`);
  return info.data[44]!;
}

/** A positive decimal string in a token's atomic units. */
export function toAtomic(amount: string, decimals: number, what: string): bigint {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) throw new MarketError("invalid_input", `${what} must be a positive decimal number, e.g. "5" or "2.5"`);
  const fraction = match[2] ?? "";
  if (fraction.length > decimals) throw new MarketError("invalid_input", `${what} has more than ${decimals} decimals`);
  return BigInt(match[1]!) * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

export function fromAtomic(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const unit = 10n ** BigInt(decimals);
  const fraction = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${abs / unit}${fraction ? `.${fraction}` : ""}`;
}

/** An amount of a collateral with `decimals` in 6-decimal USDC units, as the caps are. */
export const asUsdcAtomic = (atomic: bigint, decimals: number) =>
  decimals >= 6 ? atomic / 10n ** BigInt(decimals - 6) : atomic * 10n ** BigInt(6 - decimals);

// ---- Caps (per process, per UTC day) -----------------------------------------------------------

const today = () => new Date().toISOString().slice(0, 10);
const counters = { day: "", creates: 0, roundSpendAtomic: 0n };

function rollDay(): void {
  if (counters.day !== today()) Object.assign(counters, { day: today(), creates: 0, roundSpendAtomic: 0n });
}

export function resetCounters(): void {
  Object.assign(counters, { day: "", creates: 0, roundSpendAtomic: 0n });
}

export const createsToday = () => (rollDay(), counters.creates);
export const roundSpendToday = () => (rollDay(), counters.roundSpendAtomic);

/** Each create locks about 0.1 SOL of rent budget in the market, so creates are counted per day. */
export function checkCreateCap(ctx: Context, record: boolean): void {
  rollDay();
  if (counters.creates >= ctx.config.maxCreatesPerDay) {
    throw new MarketError(
      "market_cap_exceeded",
      `This server has created ${counters.creates} markets today, its cap (MOLPHA_MARKET_MAX_CREATES_PER_DAY=${ctx.config.maxCreatesPerDay}).`,
    );
  }
  if (record) counters.creates += 1;
}

export function checkAmountCap(atomic: bigint, capAtomic: bigint, what: string, env: string): void {
  if (atomic > capAtomic) {
    throw new MarketError("market_cap_exceeded", `${what} of ${fromAtomic(atomic, 6)} USDC is above this server's cap of ${fromAtomic(capAtomic, 6)} (${env}). Nothing was signed.`);
  }
}

/** Refuses a round above the per-round or the daily x402 cap; `record` counts a charged round. */
export function checkRoundSpend(ctx: Context, priceAtomic: bigint): void {
  rollDay();
  if (priceAtomic > ctx.config.maxRoundPriceAtomic) {
    throw new MarketError("x402_cap_exceeded", `The round costs ${fromAtomic(priceAtomic, 6)} USDC, above MOLPHA_X402_MAX_PRICE_USDC (${fromAtomic(ctx.config.maxRoundPriceAtomic, 6)}). Nothing was paid.`);
  }
  if (counters.roundSpendAtomic + priceAtomic > ctx.config.maxRoundSpendPerDayAtomic) {
    throw new MarketError(
      "x402_cap_exceeded",
      `This server has paid ${fromAtomic(counters.roundSpendAtomic, 6)} USDC for rounds today; one more would pass MOLPHA_X402_MAX_SPEND_PER_DAY_USDC (${fromAtomic(ctx.config.maxRoundSpendPerDayAtomic, 6)}). Nothing was paid.`,
    );
  }
}

export function recordRoundSpend(atomic: bigint): void {
  rollDay();
  counters.roundSpendAtomic += atomic;
}

// ---- Transactions ------------------------------------------------------------------------------

/**
 * Simulates wire bytes of any version through JSON-RPC (web3.js cannot read v1 messages). Unsigned bytes
 * skip signature checks; signed bytes are checked. `lamportsOf` asks for those accounts' balances after
 * the simulated transaction (fee included); a closed or missing account reads 0.
 */
export async function simulateWire(
  connection: web3.Connection,
  wire: Uint8Array,
  signed = false,
  lamportsOf: string[] = [],
): Promise<{ ok: boolean; error?: unknown; unitsConsumed?: number; logs: string[]; lamportsAfter?: number[] }> {
  const response = await fetch(connection.rpcEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "simulateTransaction",
      params: [
        toBase64(wire),
        {
          encoding: "base64",
          sigVerify: signed,
          replaceRecentBlockhash: !signed,
          commitment: "confirmed",
          ...(lamportsOf.length ? { accounts: { addresses: lamportsOf, encoding: "base64" } } : {}),
        },
      ],
    }),
  });
  const body = (await response.json()) as {
    error?: { message?: string };
    result?: { value?: { err?: unknown; logs?: string[] | null; unitsConsumed?: number; accounts?: Array<{ lamports?: number } | null> | null } };
  };
  if (body.error) throw new Error(`simulateTransaction: ${body.error.message ?? "RPC error"}`);
  const value = body.result?.value ?? {};
  const err = value.err ?? null;
  return {
    ok: err === null,
    ...(err !== null ? { error: err } : {}),
    ...(typeof value.unitsConsumed === "number" ? { unitsConsumed: value.unitsConsumed } : {}),
    logs: (value.logs ?? []).slice(-12),
    ...(lamportsOf.length && err === null ? { lamportsAfter: lamportsOf.map((_, i) => value.accounts?.[i]?.lamports ?? 0) } : {}),
  };
}

/** Signs a transaction the package built with the local signer, and checks the signature before returning the wire. */
export async function signLocally(signer: web3.Keypair, tx: UnsignedTransaction): Promise<Uint8Array> {
  const me = signer.publicKey.toBase58();
  if (tx.signers.length !== 1 || tx.signers[0] !== me) {
    throw new Error(`the transaction needs signatures from ${tx.signers.join(", ")}; this server signs as ${me}`);
  }
  const sign = await keypairMessageSigner(signer.secretKey);
  const wire = signedWire(tx, { [me]: await sign(tx.messageBytes) });
  if (!(await allSignaturesValid(decodeWire(wire)))) throw new MarketError("invalid_signature", "the local signature does not verify; nothing was sent");
  return wire;
}

export const sendTiming = { pollMs: 1_000, timeoutMs: 60_000 };

/** Sends signed wire bytes and waits for confirmation by polling (no websocket held open). */
export async function sendAndConfirm(connection: web3.Connection, wire: Uint8Array, what: string): Promise<string> {
  const { lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const signature = await connection.sendRawTransaction(wire, { skipPreflight: false, preflightCommitment: "confirmed" });
  const deadline = Date.now() + sendTiming.timeoutMs;
  for (;;) {
    const { value } = await connection.getSignatureStatuses([signature]);
    const status = value[0];
    if (status?.err) throw new MarketError("transaction_failed", `${what} transaction ${signature} failed on chain: ${JSON.stringify(status.err)}`, { signature });
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
    if (!status && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
      throw new MarketError("transaction_expired", `${what} transaction ${signature} expired without landing; build it again`, { signature });
    }
    if (Date.now() >= deadline) {
      throw new MarketError("transaction_unconfirmed", `${what} transaction ${signature} was sent but is not confirmed yet; check it before retrying`, { signature });
    }
    await new Promise((r) => setTimeout(r, sendTiming.pollMs));
  }
}

/**
 * Transactions this server built for an outside wallet, by sha256 of the message: `send_market_transaction`
 * sends only these, so it cannot be used to relay arbitrary transactions. In memory, per process.
 */
export const PREPARED_TTL_MS = 90_000;
const prepared = new Map<string, { action: string; signers: string[]; expiresAt: number; summary: Record<string, unknown> }>();

const messageKey = (messageBytes: Uint8Array) => createHash("sha256").update(messageBytes).digest("hex");

export function rememberPrepared(action: string, tx: UnsignedTransaction, summary: Record<string, unknown>): string {
  const now = Date.now();
  for (const [k, v] of prepared) if (v.expiresAt <= now) prepared.delete(k);
  const key = messageKey(tx.messageBytes);
  prepared.set(key, { action, signers: tx.signers, expiresAt: now + PREPARED_TTL_MS, summary });
  return key;
}

/** Checks signed wire bytes against what this server prepared; returns the entry and forgets it. */
export async function takePrepared(wire: Uint8Array): Promise<{ action: string; summary: Record<string, unknown> }> {
  let decoded;
  try {
    decoded = decodeWire(wire);
  } catch {
    throw new MarketError("invalid_transaction", "transaction is not a Solana transaction (base64 wire bytes)");
  }
  const key = messageKey(decoded.messageBytes);
  const entry = prepared.get(key);
  if (!entry || entry.expiresAt <= Date.now()) {
    prepared.delete(key);
    throw new MarketError(
      "unknown_transaction",
      "This server did not prepare this transaction in the last 90 seconds (or the message was changed). Call the write tool again with `owner` and sign what it returns.",
    );
  }
  if (entry.signers.length !== decoded.signers.length || !entry.signers.every((s, i) => s === decoded.signers[i])) {
    throw new MarketError("invalid_transaction", "the transaction's signers are not the ones it was prepared for");
  }
  if (!(await allSignaturesValid(decoded))) throw new MarketError("invalid_signature", "a signature is missing or does not verify over the message; nothing was sent");
  prepared.delete(key);
  return { action: entry.action, summary: entry.summary };
}

