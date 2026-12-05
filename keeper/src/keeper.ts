/**
 * One keeper pass: for each live binding whose market is unresolved and past `observe_after`, get an
 * attestation of the bound source (the cached paid one, else a free preview then one x402 round) and
 * submit `resolve`. Spending is capped per round, per market and per state file, and needs
 * CONFIRM_SPEND=1. The keeper holds no privileged key: anyone may run it, and a wrong attestation
 * only fails the transaction.
 */
import type { ParsedSource } from "@molpha/sdk";
import {
  bindingWarnings,
  boundSource,
  coalitionKeyFor,
  describeParams,
  keypairMessageSigner,
  payX402Round,
  planX402Round,
  preflight,
  previewBoundSource,
  quoteX402Round,
  readX402Pricing,
  recognizeSource,
  type GatewayAttestation,
} from "@molpha/pm-markets";
import type { Client } from "./client.js";
import { formatUsdc } from "./config.js";
import { authPda, decodeMarket, listLiveBindings, registryPda, type BindingView } from "@molpha/pm-markets";
import { anchorErrorName, computeBudget, resolveInstruction } from "@molpha/pm-markets";
import { simulateAndSend } from "./resolve.js";
import type { StateFile } from "./state.js";

export { bindingWarnings, boundSource };

/** The keeper's round context: its gateway, cluster and Molpha SDK. */
const roundContext = (c: Client) => ({ connection: c.connection, gatewayUrl: c.cfg.gatewayUrl, programId: c.programId, sdk: c.sdk });

export interface TickOptions {
  /** Pay nothing and send nothing: stop before the x402 payment, simulate `resolve` with a cached attestation only. */
  dryRun: boolean;
  /** Only this market (base58). */
  market?: string;
  log: (line: string) => void;
}

export type Outcome =
  | "resolved"
  | "already-resolved"
  | "waiting"
  | "window-closed"
  | "skipped"
  | "preview-failed"
  | "would-pay"
  | "round-failed"
  | "rejected"
  | "simulated"
  | "error";

const short = (k: { toBase58(): string }) => `${k.toBase58().slice(0, 6)}…`;

/** Why a round must not be paid, or `null` to pay. A dry run never pays, whatever CONFIRM_SPEND says. */
export function spendGate(
  cfg: Pick<Client["cfg"], "confirmSpend" | "maxRoundUsdc" | "maxSpendUsdc">,
  dryRun: boolean,
  priceAtomic: bigint,
  spentAtomic: bigint,
  quorum: number,
): string | null {
  if (priceAtomic > cfg.maxRoundUsdc) return `round costs ${formatUsdc(priceAtomic)} USDC, above MAX_ROUND_USDC`;
  if (spentAtomic + priceAtomic > cfg.maxSpendUsdc) return `MAX_SPEND_USDC reached (${formatUsdc(spentAtomic)} spent)`;
  const would = `would pay ${formatUsdc(priceAtomic)} USDC for a T=${quorum} round`;
  if (dryRun) return `${would} (dry run)`;
  if (!cfg.confirmSpend) return `${would} (set CONFIRM_SPEND=1)`;
  return null;
}

async function payRound(c: Client, state: StateFile, b: BindingView, src: ParsedSource, o: TickOptions): Promise<GatewayAttestation | string> {
  const key = b.market.toBase58();
  const log = o.log;
  const ctx = roundContext(c);
  const pricing = await readX402Pricing(c.connection, c.programId);
  const quorum = Math.max(b.minSignatures, pricing.minSigners);
  const plan = await planX402Round(ctx, src, quorum);
  const refused = spendGate(c.cfg, o.dryRun, plan.priceAtomic, state.totalSpentAtomic(), quorum);
  if (refused) return refused;

  const q = await quoteX402Round(ctx, plan, c.owner);
  const paid = await payX402Round(ctx, q, c.owner, await keypairMessageSigner(c.keypair.secretKey), c.cfg.maxRoundUsdc);
  // Only a 400, 402 or 409 comes before settlement; any other answer spent the payment.
  const charged = paid.charged;
  const before = state.get(key);
  state.update(key, {
    roundsPaid: before.roundsPaid + (charged ? 1 : 0),
    spentAtomic: (BigInt(before.spentAtomic) + (charged ? paid.amountAtomic : 0n)).toString(),
  });
  log(`  x402 round T=${quorum}: HTTP ${paid.http.status}, ${charged ? `paid ${formatUsdc(paid.amountAtomic)} USDC` : "not charged"}`);
  if (paid.http.status !== 200) return `round HTTP ${paid.http.status}: ${paid.error ?? ""}`;
  if (!paid.attestation) return "round answer carries no attestation";
  state.update(key, { attestation: paid.attestation, roundId: paid.roundId, lastError: undefined });
  return paid.attestation;
}

async function handle(c: Client, state: StateFile, b: BindingView, marketData: Buffer | undefined, nowSecs: number, o: TickOptions): Promise<Outcome> {
  const key = b.market.toBase58();
  const tag = `${short(b.market)} id ${b.marketId}`;
  if (!marketData) {
    o.log(`${tag}: market account missing`);
    return "error";
  }
  const m = decodeMarket(marketData);
  if (m.resolved) {
    o.log(`${tag}: resolved (${m.winningSide === 1 ? "YES" : "NO"})`);
    return "already-resolved";
  }
  if (!m.authority.equals(authPda(c.resolver.programId, b.market))) {
    o.log(`${tag}: market authority is not our PDA`);
    return "skipped";
  }
  if (b.legacy) {
    o.log(`${tag}: binding predates observe_before; run \`pnpm migrate\` before the program reads it`);
    return "skipped";
  }
  if (nowSecs < b.observeAfter) {
    o.log(`${tag}: waiting ${b.observeAfter - nowSecs} s for observe_after`);
    return "waiting";
  }
  const st = state.get(key);
  const step = nextStep(b, st.attestation, nowSecs);
  if (step.dropped) {
    o.log(`${tag}: cached attestation unusable: ${step.dropped}`);
    state.update(key, { attestation: undefined, lastError: step.dropped });
  }
  if (step.kind === "closed") {
    o.log(`${tag}: ${step.why}`);
    return "window-closed";
  }
  let att = step.kind === "submit" ? step.attestation : undefined;
  if (!att) {
    if (st.roundsPaid >= c.cfg.maxRoundsPerMarket) {
      o.log(`${tag}: ${st.roundsPaid} paid rounds, MAX_ROUNDS_PER_MARKET reached; last error: ${st.lastError ?? "-"}`);
      return "skipped";
    }
    const src = boundSource(b);
    for (const w of bindingWarnings(b, src)) o.log(`${tag}: warning: ${w}`);
    const match = recognizeSource(b.preimage, b.observeAfter);
    if (b.observeBefore) {
      // A live value inside a closing window: a preview would only spend seconds of the window.
      o.log(`${tag}: window open until ${new Date(b.observeBefore * 1000).toISOString()}${match ? ` for ${describeParams(match.params)}` : ""}; paying for a round now`);
    } else {
      const pv = await previewBoundSource(c.cfg.gatewayUrl, b);
      if (!pv.ok) {
        o.log(`${tag}: ${pv.reason}`);
        state.update(key, { lastError: pv.reason });
        return "preview-failed";
      }
      o.log(`${tag}: preview ${match ? `${describeParams(match.params)} = ` : ""}${pv.display}`);
    }
    const got = await payRound(c, state, b, src, o);
    if (typeof got === "string") {
      o.log(`${tag}: ${got}`);
      state.update(key, { lastError: got });
      return got.startsWith("would pay") ? "would-pay" : "round-failed";
    }
    att = got;
  }

  const pf = preflight(b, att, nowSecs);
  if (!pf.ok) {
    o.log(`${tag}: ${pf.reason}`);
    state.update(key, { attestation: undefined, lastError: pf.reason });
    return "rejected";
  }
  const registryInfo = await c.connection.getAccountInfo(registryPda(att.payload.registryVersion));
  if (!registryInfo) {
    o.log(`${tag}: registry v${att.payload.registryVersion} not found`);
    return "error";
  }
  const ck = coalitionKeyFor(registryInfo.data, att);
  const ix = await resolveInstruction(c.resolver, c.owner, b.market, att, ck);
  const sent = await simulateAndSend(
    c.connection,
    c.keypair,
    [...computeBudget(c.cfg.computeUnitLimit, c.cfg.computeUnitPriceMicroLamports), ix],
    !o.dryRun,
  );
  if (!sent.ok) {
    const name = anchorErrorName(sent.logs) ?? sent.error ?? "unknown";
    if (name === "AlreadyResolved" || name === "MarketAlreadyResolved") {
      o.log(`${tag}: resolved meanwhile by someone else`);
      state.update(key, { attestation: undefined, lastError: undefined });
      return "already-resolved";
    }
    o.log(`${tag}: resolve failed: ${name}`);
    state.update(key, { lastError: `resolve: ${name}` });
    return "error";
  }
  const value = BigInt(`0x${att.payload.value}`);
  if (o.dryRun) {
    o.log(`${tag}: resolve simulates clean (${sent.unitsConsumed} CU), side ${pf.side.toUpperCase()}, value word ${value}`);
    return "simulated";
  }
  state.update(key, { resolvedTx: sent.signature, attestation: undefined, lastError: undefined });
  o.log(`${tag}: RESOLVED ${pf.side.toUpperCase()} tx ${sent.signature} (${sent.unitsConsumed} CU)`);
  return "resolved";
}

/**
 * Why no round can settle the market any more, or null. Rounds are stamped when they run, so once
 * `observe_before` has passed none taken now falls inside the window: paying for one would be waste.
 */
export type NextStep =
  | { kind: "submit"; attestation: GatewayAttestation; dropped?: undefined }
  | { kind: "buy"; dropped?: string }
  | { kind: "closed"; why: string; dropped?: string };

/**
 * For a market past observe_after: submit the cached round if it still passes preflight, else buy
 * one, unless the closing window has passed. A round signed inside the window still settles the
 * market after it closes (the program bounds the round's timestamp, not the submission time), so the
 * cached round is tried first and only buying is refused. `dropped`: why a cached round was unusable.
 */
export function nextStep(b: Parameters<typeof preflight>[0] & Pick<BindingView, "observeBefore" | "fallbackAfter">, cached: GatewayAttestation | undefined, nowSecs: number): NextStep {
  let dropped: string | undefined;
  if (cached) {
    const pf = preflight(b, cached, nowSecs);
    if (pf.ok) return { kind: "submit", attestation: cached };
    dropped = pf.reason;
  }
  const why = windowClosed(b, nowSecs);
  return why ? { kind: "closed", why, dropped } : { kind: "buy", dropped };
}

export function windowClosed(b: Pick<BindingView, "observeBefore" | "fallbackAfter">, nowSecs: number): string | null {
  if (!b.observeBefore || nowSecs <= b.observeBefore) return null;
  const at = (t: number) => new Date(t * 1000).toISOString();
  return `closing window ended ${at(b.observeBefore)} unresolved; only the fallback resolver can settle it, from ${at(b.fallbackAfter)}`;
}

/**
 * When the keeper should look again: the earliest `observe_after` still ahead among windowed markets
 * (unix s), so a 2-minute window is not half spent waiting for the next poll; null if none.
 */
export function nextWindowStart(bindings: Pick<BindingView, "observeAfter" | "observeBefore">[], nowSecs: number): number | null {
  const ahead = bindings.filter((b) => b.observeBefore && b.observeAfter > nowSecs).map((b) => b.observeAfter);
  return ahead.length ? Math.min(...ahead) : null;
}

export interface TickResult {
  outcomes: Record<string, Outcome>;
  /** See `nextWindowStart`. */
  nextWindowAt: number | null;
}

export async function tick(c: Client, state: StateFile, o: TickOptions): Promise<Record<string, Outcome>> {
  return (await tickDetailed(c, state, o)).outcomes;
}

export async function tickDetailed(c: Client, state: StateFile, o: TickOptions): Promise<TickResult> {
  const bindings = (await listLiveBindings(c.connection, c.resolver.programId)).filter((b) => !o.market || b.market.toBase58() === o.market);
  const markets = await c.connection.getMultipleAccountsInfo(bindings.map((b) => b.market));
  const slot = await c.connection.getSlot("confirmed");
  // The round is stamped by the gateway's clock, not the chain's: a block time a few seconds behind
  // must not make the keeper wait out part of a window.
  const nowSecs = Math.max((await c.connection.getBlockTime(slot)) ?? 0, Math.floor(Date.now() / 1000));
  const out: Record<string, Outcome> = {};
  for (const [i, b] of bindings.entries()) {
    try {
      out[b.market.toBase58()] = await handle(c, state, b, markets[i]?.data, nowSecs, o);
    } catch (e) {
      o.log(`${short(b.market)}: ${e instanceof Error ? e.message : String(e)}`);
      out[b.market.toBase58()] = "error";
    }
  }
  return { outcomes: out, nextWindowAt: nextWindowStart(bindings, nowSecs) };
}
