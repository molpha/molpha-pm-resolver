/**
 * The create flow behind `/create`: form inputs → `MarketSpec` (same rules as `templateMarketSpec`
 * in `@molpha/pm-markets`), then build, simulate, sign and send one v1 transaction.
 */
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal } from "@molpha/sdk";
import { createSolanaRpc, getBase64Decoder } from "@solana/kit";
import {
  pmAmmProgram,
  createMarketLegacyTransactions,
  createMarketV1Message,
  depositLiquidityInstruction,
  MIN_SETTLE_SECS,
  resolverProgram,
  type MarketSpec,
} from "./market";
import { RESOLVER_PROGRAM_ID, type RuleOp } from "./programs";
import { buildSource } from "./catalog/build";
import {
  HL_CANDLE_CLOSE,
  HL_OPEN_INTEREST,
  HL_INTERVAL_MS,
  MIN_LEAD_SECS,
  checkOpenable,
  checkThreshold,
  describeParams,
  normalizeParams,
  templateInfo,
  type HlInterval,
  type TemplateParams,
} from "./catalog/rules";

export { MARKET_INTERVALS, MIN_LEAD_SECS } from "./catalog/rules";

export const RULE_LABEL: Record<RuleOp, string> = {
  gt: "above",
  gte: "at or above",
  lt: "below",
  lte: "at or below",
  eq: "exactly",
};
export const RULE_SYMBOL: Record<RuleOp, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤", eq: "=" };

export interface CreateForm {
  /** Template parameters as the form holds them (`template` plus its fields); `normalizeParams` checks them. */
  params: Record<string, unknown>;
  op: RuleOp;
  /** Decimal string, at most the template's decimals. */
  threshold: string;
  minSignatures: number;
  fallback: string;
  name: string;
  priceBps: number;
  /** mUSDC to deposit in the same transaction; 0 for none. */
  liquidity: number;
  collateralMint: web3.PublicKey;
}

/** The first candle start whose close is at least `MIN_LEAD_SECS` + 5 min from now. */
export function nextCandleStart(interval: HlInterval, nowMs = Date.now()): number {
  const len = HL_INTERVAL_MS[interval];
  let start = Math.floor(nowMs / len) * len;
  while (start + len < nowMs + (MIN_LEAD_SECS + 300) * 1000) start += len;
  return start;
}

/** The question when the creator leaves it empty; 64 bytes at most (pm-AMM's name). */
export function defaultName(p: TemplateParams, op: RuleOp, threshold: string): string {
  if (p.template === HL_CANDLE_CLOSE) return fitName(`${p.coin} ${p.interval} close`, ` ${RULE_LABEL[op]} ${threshold}?`);
  return fitName(...nameParts(p, op, threshold));
}

/** `desc` + `tail` in at most 64 bytes (pm-AMM's name): the description is shortened, never the rule or threshold. */
function fitName(desc: string, tail: string): string {
  const bytes = (x: string) => new TextEncoder().encode(x).length;
  if (bytes(desc + tail) <= 64) return desc + tail;
  while (desc && bytes(`${desc}…${tail}`) > 64) desc = desc.slice(0, -1);
  return `${desc.trimEnd()}…${tail}`;
}

/** The name's description and rule; a live template puts its hour after the threshold. */
function nameParts(p: TemplateParams, op: RuleOp, threshold: string): [string, string] {
  if (p.template === HL_OPEN_INTEREST) return [`${p.coin} open interest`, ` ${RULE_LABEL[op]} ${threshold} at ${p.hour.replace("T", " ")}:00 UTC?`];
  return [describeParams(p), ` ${RULE_LABEL[op]} ${threshold}?`];
}


/** Whether a market on these raw parameters can open at `nowSecs` (closes far enough ahead, within the horizon). */
export function canOpen(raw: Record<string, unknown>, nowSecs: number): boolean {
  try {
    checkOpenable(normalizeParams(raw), nowSecs);
    return true;
  } catch {
    return false;
  }
}

/** The next `n` UTC hours (`YYYY-MM-DDTHH`) from the current one. */
export function upcomingHours(nowMs: number, n: number): string[] {
  const first = Math.floor(nowMs / 3_600_000) * 3_600_000;
  return Array.from({ length: n }, (_, i) => new Date(first + i * 3_600_000).toISOString().slice(0, 13));
}

/** The next `n` weekdays (`YYYY-MM-DD`) from today (UTC). */
export function upcomingWeekdays(nowMs: number, n: number): string[] {
  const out: string[] = [];
  for (let d = Math.floor(nowMs / 86_400_000) * 86_400_000; out.length < n; d += 86_400_000) {
    if (![0, 6].includes(new Date(d).getUTCDay())) out.push(new Date(d).toISOString().slice(0, 10));
  }
  return out;
}

export function randomMarketId(): bigint {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigUint64(0, true);
}

/** Validate the form and turn it into a spec; throws a user-facing message. */
export function buildSpec(f: CreateForm, marketId: bigint, nowSecs: number): MarketSpec {
  const params = normalizeParams(f.params);
  // Trading stops by the time the value is fixed or published; rounds read it once it is out.
  const times = checkOpenable(params, nowSecs);
  const threshold = checkThreshold(params.template, f.threshold);
  // The program's floor is 2 (`MIN_SIGNATURES_FLOOR`); devnet sells rounds of 3 or more.
  if (!Number.isInteger(f.minSignatures) || f.minSignatures < 2 || f.minSignatures > 64) {
    throw new Error("Minimum signatures: 2 to 64.");
  }
  if (!f.fallback.trim()) throw new Error("Connect a wallet (it becomes the fallback resolver) or enter one under Market settings.");
  let fallback: web3.PublicKey;
  try {
    fallback = new web3.PublicKey(f.fallback.trim());
  } catch {
    throw new Error("Fallback resolver: not a valid address.");
  }
  const name = f.name.trim() || defaultName(params, f.op, threshold);
  if (new TextEncoder().encode(name).length > 64) throw new Error("Question: 64 bytes at most.");
  if (f.priceBps < 100 || f.priceBps > 9900) throw new Error("Initial YES price: 1% to 99%.");
  const endTs = times.closesAt;
  const observeAfter = Math.max(times.readyAt, endTs + MIN_SETTLE_SECS);
  return {
    marketId,
    endTs,
    observeAfter,
    // Live templates read the value at round time: only rounds in this window count.
    observeBefore: times.windowSecs ? observeAfter + times.windowSecs : 0,
    fallbackAfter: observeAfter + times.fallbackDelaySecs,
    source: buildSource(params),
    ruleOp: f.op,
    threshold: encodeInt256Decimal(threshold, templateInfo(params.template).value.decimals),
    minSignatures: f.minSignatures,
    fallbackResolver: fallback,
    name,
    initialPriceBps: f.priceBps,
    collateralMint: f.collateralMint,
  };
}

export async function buildCreateTransaction(
  connection: web3.Connection,
  rpcUrl: string,
  creator: web3.PublicKey,
  spec: MarketSpec,
  liquidity: number,
) {
  const extra =
    liquidity > 0
      ? [
          await depositLiquidityInstruction(
            pmAmmProgram(connection),
            creator,
            spec.marketId,
            spec.collateralMint,
            BigInt(Math.round(liquidity * 1e6)),
          ),
        ]
      : [];
  const rpc = createSolanaRpc(rpcUrl);
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const built = await createMarketV1Message(resolverProgram(connection, RESOLVER_PROGRAM_ID), creator, spec, bh, extra);
  return { ...built, blockhash: bh.blockhash as string, lastValidBlockHeight: bh.lastValidBlockHeight };
}

/** The same market for wallets without v1: two or three legacy transactions, sent in order. */
export async function buildCreateLegacyTransactions(
  connection: web3.Connection,
  creator: web3.PublicKey,
  spec: MarketSpec,
  liquidity: number,
) {
  const extra =
    liquidity > 0
      ? [
          await depositLiquidityInstruction(
            pmAmmProgram(connection),
            creator,
            spec.marketId,
            spec.collateralMint,
            BigInt(Math.round(liquidity * 1e6)),
          ),
        ]
      : [];
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const txs = await createMarketLegacyTransactions(resolverProgram(connection, RESOLVER_PROGRAM_ID), creator, spec, blockhash, extra);
  return { txs, blockhash, lastValidBlockHeight };
}

const b64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);

/** Simulate unsigned bytes (no signature check). */
export async function simulateWire(rpcUrl: string, wire: Uint8Array) {
  const rpc = createSolanaRpc(rpcUrl);
  const sim = await rpc
    .simulateTransaction(b64(wire) as never, { encoding: "base64", commitment: "confirmed", sigVerify: false, replaceRecentBlockhash: true })
    .send();
  return {
    err: sim.value.err ? JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v)) : null,
    unitsConsumed: sim.value.unitsConsumed != null ? Number(sim.value.unitsConsumed) : null,
    logs: (sim.value.logs ?? []) as string[],
  };
}

/** Send signed v1 bytes (base64: a v1 transaction can exceed the base58 size the RPC accepts). */
export async function sendWire(rpcUrl: string, wire: Uint8Array): Promise<string> {
  const rpc = createSolanaRpc(rpcUrl);
  return rpc.sendTransaction(b64(wire) as never, { encoding: "base64", preflightCommitment: "confirmed" }).send();
}
