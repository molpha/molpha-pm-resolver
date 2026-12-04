/**
 * One keeper pass: for each live binding whose market is unresolved and past `observe_after`, get an
 * attestation of the bound source (the cached paid one, else a free preview then one x402 round) and
 * submit `resolve`. Spending is capped per round, per market and per state file, and needs
 * CONFIRM_SPEND=1. The keeper holds no privileged key: anyone may run it, and a wrong attestation
 * only fails the transaction.
 */
import { bytesToHex, fallbackWords, parseCanonicalSource, type ParsedSource } from "@molpha/sdk";
import { coalitionKeyFor, isGatewayAttestation, preflight, type GatewayAttestation } from "@molpha/pm-markets";
import type { Client } from "./client.js";
import { formatUsdc } from "./config.js";
import { asRecord, errorText, http } from "./http.js";
import { authPda, decodeMarket, listLiveBindings, registryPda, type BindingView } from "@molpha/pm-markets";
import { anchorErrorName, computeBudget, resolveInstruction } from "@molpha/pm-markets";
import { simulateAndSend } from "./resolve.js";
import type { StateFile } from "./state.js";
import { pay, planRound, quote, readPricing } from "./x402.js";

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
  | "skipped"
  | "preview-failed"
  | "would-pay"
  | "round-failed"
  | "rejected"
  | "simulated"
  | "error";

const short = (k: { toBase58(): string }) => `${k.toBase58().slice(0, 6)}…`;

/** The bound source, from the preimage on chain; its ID must be the binding's (init checked it). */
export function boundSource(b: BindingView): ParsedSource {
  const src = parseCanonicalSource(b.preimage);
  if (bytesToHex(src.id) !== bytesToHex(b.sourceId)) throw new Error("preimage does not hash to the binding's source ID");
  return src;
}

/**
 * Binding fields the creator typed that the program cannot check against the preimage: the value
 * kind must match the source's output type, every fallback word must be a void value (or a
 * fallback round resolves as if it were data), and the source should be exact mode (a tolerance
 * median can differ from round to round, so a cranker could shop for a side).
 */
export function bindingWarnings(b: BindingView, src: ParsedSource): string[] {
  const out: string[] = [];
  const type = src.doc.output.type;
  const kind = type === "int256" ? "int256" : type === "uint256" ? "uint256" : "word";
  if (kind !== b.valueKind) out.push(`value_kind is ${b.valueKind}, the source outputs ${type}`);
  const voids = new Set(b.voidValues.map((v) => bytesToHex(v)));
  const missing = fallbackWords(src).filter((w) => !voids.has(w.replace(/^0x/, "")));
  if (missing.length > 0) out.push(`fallback words not in void_values: ${missing.join(", ")}`);
  if (src.doc.aggregation) out.push(`source is ${src.doc.aggregation.mode} mode, not exact`);
  return out;
}

/** Free: runs the source once through the gateway's dry run. Refuses a source that errors or is inconclusive. */
export async function previewOk(c: Client, b: BindingView, src: ParsedSource): Promise<{ ok: true; display: string } | { ok: false; why: string }> {
  const r = await http(c.cfg.gatewayUrl, "/v1/source/preview", { body: { source: JSON.parse(src.canonical) as unknown } });
  if (r.status !== 200) return { ok: false, why: `preview HTTP ${r.status}: ${errorText(r)}` };
  const d = asRecord(asRecord(r.body)?.data) ?? {};
  const err = asRecord(d.error);
  if (err) return { ok: false, why: `preview ${String(err.stage)}: ${String(err.message)}` };
  if (asRecord(d.policy)?.outcome === "inconclusive") return { ok: false, why: "preview: policy inconclusive (would sign the fallback)" };
  const v = asRecord(d.value);
  if (!v || typeof v.encoded !== "string") return { ok: false, why: "preview returned no value" };
  const enc = v.encoded.replace(/^0x/, "");
  if (b.voidValues.some((w) => bytesToHex(w) === enc)) return { ok: false, why: "preview value is a fallback word" };
  return { ok: true, display: String(v.display) };
}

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
  const pricing = await readPricing(c);
  const quorum = Math.max(b.minSignatures, pricing.minSigners);
  const plan = await planRound(c, src, quorum);
  const refused = spendGate(c.cfg, o.dryRun, plan.priceAtomic, state.totalSpentAtomic(), quorum);
  if (refused) return refused;

  const q = await quote(c, plan);
  const paid = await pay(c, q, c.cfg.maxRoundUsdc);
  // Only a 400, 402 or 409 comes before settlement; any other answer spent the payment.
  const charged = ![400, 402, 409].includes(paid.http.status);
  const before = state.get(key);
  state.update(key, {
    roundsPaid: before.roundsPaid + (charged ? 1 : 0),
    spentAtomic: (BigInt(before.spentAtomic) + (charged ? paid.amountAtomic : 0n)).toString(),
  });
  log(`  x402 round T=${quorum}: HTTP ${paid.http.status}, ${charged ? `paid ${formatUsdc(paid.amountAtomic)} USDC` : "not charged"}`);
  if (paid.http.status !== 200) return `round HTTP ${paid.http.status}: ${errorText(paid.http)}`;
  const d = asRecord(asRecord(paid.http.body)?.data) ?? {};
  if (!isGatewayAttestation(d.attestation)) return "round answer carries no attestation";
  state.update(key, { attestation: d.attestation, roundId: typeof d.roundId === "string" ? d.roundId : undefined, lastError: undefined });
  return d.attestation;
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
  if (nowSecs < b.observeAfter) {
    o.log(`${tag}: waiting ${b.observeAfter - nowSecs} s for observe_after`);
    return "waiting";
  }
  const st = state.get(key);
  let att = st.attestation;
  if (att) {
    const pf = preflight(b, att, nowSecs);
    if (!pf.ok) {
      o.log(`${tag}: cached attestation unusable: ${pf.reason}`);
      state.update(key, { attestation: undefined, lastError: pf.reason });
      att = undefined;
    }
  }
  if (!att) {
    if (st.roundsPaid >= c.cfg.maxRoundsPerMarket) {
      o.log(`${tag}: ${st.roundsPaid} paid rounds, MAX_ROUNDS_PER_MARKET reached; last error: ${st.lastError ?? "-"}`);
      return "skipped";
    }
    const src = boundSource(b);
    for (const w of bindingWarnings(b, src)) o.log(`${tag}: warning: ${w}`);
    const pv = await previewOk(c, b, src);
    if (!pv.ok) {
      o.log(`${tag}: ${pv.why}`);
      state.update(key, { lastError: pv.why });
      return "preview-failed";
    }
    o.log(`${tag}: preview ${pv.display}`);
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

export async function tick(c: Client, state: StateFile, o: TickOptions): Promise<Record<string, Outcome>> {
  const bindings = (await listLiveBindings(c.connection, c.resolver.programId)).filter((b) => !o.market || b.market.toBase58() === o.market);
  const markets = await c.connection.getMultipleAccountsInfo(bindings.map((b) => b.market));
  const slot = await c.connection.getSlot("confirmed");
  const nowSecs = (await c.connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  const out: Record<string, Outcome> = {};
  for (const [i, b] of bindings.entries()) {
    try {
      out[b.market.toBase58()] = await handle(c, state, b, markets[i]?.data, nowSecs, o);
    } catch (e) {
      o.log(`${short(b.market)}: ${e instanceof Error ? e.message : String(e)}`);
      out[b.market.toBase58()] = "error";
    }
  }
  return out;
}
