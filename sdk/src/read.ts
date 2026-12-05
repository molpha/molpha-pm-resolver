/**
 * Read resolver markets as plain data: binding + pm-AMM market + whether the source is pinned
 * (`checkBinding`), the YES price, a wallet's position, and the event that settled the market.
 */
import { BorshEventCoder, web3 } from "@anchor-lang/core";
import { bytesToHex, formatInt256Decimal } from "@molpha/sdk";
import { PmAmmClient, type MarketAccount } from "./pm-amm.js";
import { i80f48ToNumber, priceFromReserves } from "@pm-amm/sdk/math";
import { bindingPda, decodeBinding, listLiveBindings, PM_AMM_PROGRAM_ID, RESOLVER_IDL, type BindingView, type RuleOp } from "./programs.js";
import { RULE_SYMBOL } from "./spec.js";
import { checkBinding, type MarketCheck } from "./templates.js";

const TOKEN_PROGRAM_ID = new web3.PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA_PROGRAM_ID = new web3.PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const ataOf = (owner: web3.PublicKey, mint: web3.PublicKey) =>
  web3.PublicKey.findProgramAddressSync([owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()], ATA_PROGRAM_ID)[0];

/** `closed`: unresolved, and its closing window has passed: only the fallback resolver can settle it. */
export type MarketStatus = "trading" | "settling" | "resolvable" | "closed" | "resolved";

export interface MarketSummary {
  market: string;
  marketId: string;
  name: string;
  binding: string;
  creator: string;
  status: MarketStatus;
  resolved: boolean;
  /** Null until resolved. */
  winningSide: "yes" | "no" | null;
  /** Mid YES price, 0..1, from reserves at the last accrual (pm-AMM's own formula). */
  yesPrice: number;
  /** Trading closes (pm-AMM `end_ts`), unix s. */
  endTs: number;
  /** A round must be signed at or after this to resolve, unix s. */
  observeAfter: number;
  /** ...and at or before this; 0 = no closing window. */
  observeBefore: number;
  /** The fallback resolver may settle either side from this time, unix s. */
  fallbackAfter: number;
  fallbackResolver: string | null;
  collateralMint: string;
  yesMint: string;
  noMint: string;
  /** The settlement rule as text, e.g. `close > 67.16`. */
  rule: string;
  ruleOp: RuleOp;
  threshold: string;
  minSignatures: number;
  sourceId: string;
  template: string | null;
  templateParams: Record<string, unknown> | null;
  pinned: boolean;
  issues: string[];
}

/** The settlement-side fields of a market, from its pm-AMM account and binding. */
export function summarize(binding: BindingView, m: MarketAccount, nowSecs: number): MarketSummary {
  const check: MarketCheck = checkBinding(binding);
  const decimals = check.match?.decimals ?? 0;
  const threshold = binding.valueKind === "int256" ? formatInt256Decimal(binding.ruleThreshold, decimals) : bytesToHex(binding.ruleThreshold);
  const status: MarketStatus = m.resolved
    ? "resolved"
    : nowSecs < binding.endTs
      ? "trading"
      : nowSecs < binding.observeAfter
        ? "settling"
        : binding.observeBefore && nowSecs > binding.observeBefore
          ? "closed"
          : "resolvable";
  return {
    market: binding.market.toBase58(),
    marketId: binding.marketId.toString(),
    name: decodeName(m.name),
    binding: binding.address.toBase58(),
    creator: binding.creator.toBase58(),
    status,
    resolved: m.resolved,
    winningSide: m.resolved ? (m.winningSide === 1 ? "yes" : "no") : null,
    yesPrice: yesPrice(m, nowSecs),
    endTs: binding.endTs,
    observeAfter: binding.observeAfter,
    observeBefore: binding.observeBefore,
    fallbackAfter: binding.fallbackAfter,
    fallbackResolver: binding.fallbackResolver?.toBase58() ?? null,
    collateralMint: m.collateralMint.toBase58(),
    yesMint: m.yesMint.toBase58(),
    noMint: m.noMint.toBase58(),
    rule: `value ${RULE_SYMBOL[binding.ruleOp]} ${threshold}`,
    ruleOp: binding.ruleOp,
    threshold,
    minSignatures: binding.minSignatures,
    sourceId: bytesToHex(binding.sourceId),
    template: check.match?.template ?? null,
    templateParams: check.match ? { ...check.match.params, closesAt: check.match.closesAt } : null,
    pinned: check.pinned,
    issues: check.issues,
  };
}

/** pm-AMM's displayed price: reserves paired with L_eff at the last accrual (as its app does). */
export function yesPrice(m: MarketAccount, nowSecs: number): number {
  if (m.resolved) return m.winningSide === 1 ? 1 : m.winningSide === 2 ? 0 : 0.5;
  const endTs = Number(m.endTs.toString());
  const lZero = i80f48ToNumber(m.lZero as never);
  const x = i80f48ToNumber(m.reserveYes as never);
  const y = i80f48ToNumber(m.reserveNo as never);
  const lEff = lZero * Math.sqrt(Math.max(endTs - Number(m.lastAccrualTs.toString()), 1));
  if (lEff > 0 && (x > 0 || y > 0)) {
    const p = priceFromReserves(x, y, lEff);
    return nowSecs >= endTs ? Math.max(0.001, Math.min(0.999, p)) : p;
  }
  return m.initialPriceBps > 0 ? m.initialPriceBps / 10_000 : 0.5;
}

export function decodeName(name: number[] | Uint8Array): string {
  const b = Uint8Array.from(name);
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return new TextDecoder().decode(b.subarray(0, end));
}

export function pmAmmClient(connection: web3.Connection, collateralMint: web3.PublicKey): PmAmmClient {
  return PmAmmClient.readOnly(connection, PM_AMM_PROGRAM_ID, collateralMint);
}

/** Every live market of the resolver, newest close first. */
export async function listMarkets(connection: web3.Connection, resolver: web3.PublicKey, nowSecs = Math.floor(Date.now() / 1000)): Promise<MarketSummary[]> {
  const bindings = await listLiveBindings(connection, resolver);
  if (bindings.length === 0) return [];
  const client = pmAmmClient(connection, web3.PublicKey.default);
  const markets = (await client.program.account.market!.fetchMultiple(bindings.map((b) => b.market))) as (MarketAccount | null)[];
  const out: MarketSummary[] = [];
  bindings.forEach((b, i) => {
    const m = markets[i];
    if (m) out.push(summarize(b, m, nowSecs));
  });
  return out.sort((a, b) => b.endTs - a.endTs);
}

/** One market by its pm-AMM market address; null when it has no resolver binding. */
export async function readMarket(
  connection: web3.Connection,
  resolver: web3.PublicKey,
  market: web3.PublicKey,
  nowSecs = Math.floor(Date.now() / 1000),
): Promise<{ summary: MarketSummary; binding: BindingView; account: MarketAccount } | null> {
  const bindingAddress = bindingPda(resolver, market);
  const [bInfo] = await connection.getMultipleAccountsInfo([bindingAddress], "confirmed");
  if (!bInfo || !bInfo.owner.equals(resolver)) return null;
  const binding = decodeBinding(bindingAddress, bInfo.data);
  const account = await pmAmmClient(connection, web3.PublicKey.default).fetchMarket(market);
  if (!account) return null;
  return { summary: summarize(binding, account, nowSecs), binding, account };
}

export interface Position {
  owner: string;
  /** Atomic amounts as decimal strings. */
  collateral: string;
  yes: string;
  no: string;
}

/** A wallet's collateral, YES and NO balances for a market (0 when an account does not exist). */
export async function readPosition(connection: web3.Connection, owner: web3.PublicKey, m: Pick<MarketAccount, "collateralMint" | "yesMint" | "noMint">): Promise<Position> {
  const atas = [ataOf(owner, m.collateralMint), ataOf(owner, m.yesMint), ataOf(owner, m.noMint)];
  const infos = await connection.getMultipleAccountsInfo(atas, "confirmed");
  const amount = (i: number) => {
    const d = infos[i]?.data;
    return d && d.length >= 72 ? d.readBigUInt64LE(64).toString() : "0";
  };
  return { owner: owner.toBase58(), collateral: amount(0), yes: amount(1), no: amount(2) };
}

const resolverEvents = new BorshEventCoder(RESOLVER_IDL);
const variant = <T extends string>(e: unknown): T => Object.keys(e as object)[0]!.toLowerCase() as T;

export type Resolution =
  | {
      kind: "molpha";
      signature: string;
      blockTime: number | null;
      sourceId: string;
      /** Hex of the signed 32-byte value. */
      value: string;
      timestampMs: string;
      registryVersion: number;
      signaturesRequired: number;
      side: "yes" | "no";
      cranker: string;
    }
  | { kind: "fallback"; signature: string; blockTime: number | null; side: "yes" | "no"; resolver: string };

/** The resolver's `Resolved` / `FallbackResolved` event in a transaction's logs. */
export function parseResolution(logs: string[], signature: string, blockTime: number | null): Resolution | null {
  const prefix = "Program data: ";
  for (const line of logs) {
    if (!line.startsWith(prefix)) continue;
    const ev = resolverEvents.decode(line.slice(prefix.length));
    if (!ev) continue;
    const d = ev.data as Record<string, any>;
    if (ev.name === "Resolved") {
      return {
        kind: "molpha",
        signature,
        blockTime,
        sourceId: bytesToHex(Uint8Array.from(d.source_id)),
        value: bytesToHex(Uint8Array.from(d.value)),
        timestampMs: d.timestamp_ms.toString(),
        registryVersion: d.registry_version,
        signaturesRequired: d.signatures_required,
        side: variant(d.side),
        cranker: (d.cranker as web3.PublicKey).toBase58(),
      };
    }
    if (ev.name === "FallbackResolved") {
      return { kind: "fallback", signature, blockTime, side: variant(d.side), resolver: (d.resolver as web3.PublicKey).toBase58() };
    }
  }
  return null;
}

/** The event that settled a market, from the transactions that touched its binding. */
export async function readResolution(connection: web3.Connection, binding: web3.PublicKey): Promise<Resolution | null> {
  const sigs = await connection.getSignaturesForAddress(binding, { limit: 25 }, "confirmed");
  for (const s of sigs) {
    if (s.err) continue;
    // The creation transaction is v1, which web3.js cannot read: skip anything it refuses.
    const tx = await connection.getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
    const ev = parseResolution(tx?.meta?.logMessages ?? [], s.signature, s.blockTime ?? null);
    if (ev) return ev;
  }
  return null;
}
