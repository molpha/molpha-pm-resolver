/**
 * The demo's adversarial check: genuine Molpha rounds that must NOT resolve a market, sent to the program
 * so the rejection happens on-chain (the keeper and the MCP server refuse them off-chain first).
 *
 * - wrong source: a real signed round for another source (the HL SOL 1m fixture). `resolve` fails with
 *   `WrongSource`, right after the registry check, on any unresolved market. Free.
 * - below min_signatures: a real round on the market's own source, bought one signature below the
 *   binding's `min_signatures`. Fails with `BelowMinSignatures`, before the time and signature checks.
 *   The protocol sells no round below `ProtocolConfig.min_signers` (3 on devnet), so the market needs
 *   `min_signatures` of at least that + 1 for this case. Costs one x402 round.
 */
import { web3 } from "@anchor-lang/core";
import {
  anchorErrorName,
  authPda,
  bindingPda,
  boundSource,
  coalitionKeyFor,
  computeBudget,
  decodeBinding,
  decodeMarket,
  keypairMessageSigner,
  payX402Round,
  planX402Round,
  previewBoundSource,
  quoteX402Round,
  readX402Pricing,
  registryPda,
  resolveInstruction,
  type BindingView,
  type GatewayAttestation,
} from "@molpha/pm-markets";
import type { Client } from "./client.js";
import { formatUsdc } from "./config.js";
import { hlRounds } from "./fixtures.js";
import { spendGate } from "./keeper.js";

/** The quorum of a genuine round that must fail `min_signatures`, or why there is none. */
export function belowQuorum(minSignatures: number, protocolMinSigners: number): { quorum: number } | { reason: string } {
  const quorum = minSignatures - 1;
  if (quorum < protocolMinSigners) {
    return {
      reason:
        `the binding requires ${minSignatures} signatures and the protocol sells rounds of at least ${protocolMinSigners}, ` +
        `so no genuine round falls below it: create the demo market with --min-signatures ${protocolMinSigners + 1} or more`,
    };
  }
  return { quorum };
}

/** Compute budget plus `resolve(attestation)` for `b`, with the coalition key from the registry the round names. */
export async function resolveIxs(c: Client, b: BindingView, att: GatewayAttestation): Promise<web3.TransactionInstruction[]> {
  const info = await c.connection.getAccountInfo(registryPda(att.payload.registryVersion), "confirmed");
  if (!info) throw new Error(`registry v${att.payload.registryVersion} is not on this cluster`);
  const ix = await resolveInstruction(c.resolver, c.owner, b.market, att, coalitionKeyFor(info.data, att));
  return [...computeBudget(c.cfg.computeUnitLimit, c.cfg.computeUnitPriceMicroLamports), ix];
}

export interface Rejection {
  /** The program error the simulation hit (`WrongSource`, ...), or null if the transaction would succeed. */
  simulated: string | null;
  /** The landed transaction (with `send`), and the error read back from its on-chain logs. */
  signature?: string;
  onChain?: string | null;
}

type RejectionConnection = Pick<
  web3.Connection,
  "getLatestBlockhash" | "simulateTransaction" | "sendTransaction" | "confirmTransaction" | "getTransaction"
>;

/**
 * Simulates, then (with `send`) lands the transaction with preflight skipped, so the failure is on-chain
 * and visible in an explorer. Never sends a transaction that simulates clean: this only proves rejections.
 */
export async function landRejection(
  connection: RejectionConnection,
  payer: web3.Keypair,
  instructions: web3.TransactionInstruction[],
  send: boolean,
): Promise<Rejection> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const msg = new web3.TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions }).compileToLegacyMessage();
  const tx = new web3.VersionedTransaction(msg);
  tx.sign([payer]);
  const sim = await connection.simulateTransaction(tx, { sigVerify: true, commitment: "confirmed" });
  if (!sim.value.err) return { simulated: null };
  const simulated = anchorErrorName(sim.value.logs ?? []) ?? JSON.stringify(sim.value.err);
  if (!send) return { simulated };
  const signature = await connection.sendTransaction(tx, { skipPreflight: true });
  try {
    await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  } catch (e) {
    // This web3 build throws the landed transaction's error (`{ InstructionError: … }`) instead of
    // returning it: that is the expected outcome here. Anything else (expiry, network) is real.
    if (!(e && typeof e === "object" && "InstructionError" in e)) throw e;
  }
  let landed = null;
  for (let i = 0; i < 10 && !landed; i++) {
    landed = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (!landed) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!landed) throw new Error(`sent ${signature} but could not read it back`);
  const err = landed?.meta?.err;
  const onChain = err ? (anchorErrorName(landed?.meta?.logMessages ?? []) ?? JSON.stringify(err)) : null;
  return { simulated, signature, onChain };
}

/** An explorer link for the cluster the RPC URL names (devnet unless it says mainnet or testnet). */
export function explorerTx(signature: string, rpcUrl: string): string {
  const cluster = /mainnet/i.test(rpcUrl) ? "" : /testnet/i.test(rpcUrl) ? "?cluster=testnet" : "?cluster=devnet";
  return `https://explorer.solana.com/tx/${signature}${cluster}`;
}

/** The free wrong-source round: the HL SOL 1m fixture, a genuine registry v5 attestation of another source. */
export const wrongSourceAttestation = (): GatewayAttestation => hlRounds().rounds[0]!.attestation;

export interface AdversarialOptions {
  market: web3.PublicKey;
  /** Land the failing transactions on-chain (preflight skipped). Without it, simulate only. */
  send: boolean;
  /** Buy the below-min round (one x402 round; needs CONFIRM_SPEND=1 and MAX_ROUND_USDC). */
  pay: boolean;
  log: (line: string) => void;
}

export interface CaseResult {
  name: "wrong-source" | "below-min-signatures";
  expected: string;
  /** Why the case did not run, if it did not. */
  skipped?: string;
  result?: Rejection;
  /** The program rejected the round with the expected error (on-chain with `send`, else in simulation). */
  pass?: boolean;
}

async function readBindingAndMarket(c: Client, market: web3.PublicKey) {
  const bAddr = bindingPda(c.resolver.programId, market);
  const [bInfo, mInfo] = await c.connection.getMultipleAccountsInfo([bAddr, market], "confirmed");
  if (!bInfo) throw new Error(`no resolver binding for market ${market.toBase58()}`);
  if (!mInfo) throw new Error(`market ${market.toBase58()} not found`);
  return { b: decodeBinding(bAddr, bInfo.data), m: decodeMarket(mInfo.data) };
}

async function runCase(c: Client, b: BindingView, name: CaseResult["name"], expected: string, att: GatewayAttestation, o: AdversarialOptions): Promise<CaseResult> {
  const result = await landRejection(c.connection, c.keypair, await resolveIxs(c, b, att), o.send);
  const seen = o.send ? result.onChain : result.simulated;
  const pass = seen === expected;
  o.log(
    `${name}: simulation ${result.simulated ?? "SUCCEEDS (not sent)"}` +
      (result.signature ? `; landed ${explorerTx(result.signature, c.cfg.rpcUrl)} with ${result.onChain ?? "NO ERROR"}` : "") +
      ` -> ${pass ? "PASS" : `FAIL (expected ${expected})`}`,
  );
  return { name, expected, result, pass };
}

/** Both adversarial cases against one unresolved market; the market must still be unresolved afterwards. */
export async function runAdversarial(c: Client, o: AdversarialOptions): Promise<{ cases: CaseResult[]; stillUnresolved: boolean }> {
  const { b, m } = await readBindingAndMarket(c, o.market);
  if (m.resolved) throw new Error("the market is already resolved: use an unresolved one");
  if (!m.authority.equals(authPda(c.resolver.programId, b.market))) throw new Error("the market's authority is not this resolver's PDA");
  o.log(`market ${o.market.toBase58()} (id ${b.marketId}), min_signatures ${b.minSignatures}, ${o.send ? "SEND (preflight skipped)" : "simulate only"}`);

  const cases: CaseResult[] = [];
  cases.push(await runCase(c, b, "wrong-source", "WrongSource", wrongSourceAttestation(), o));

  const below: CaseResult = { name: "below-min-signatures", expected: "BelowMinSignatures" };
  const ctx = { connection: c.connection, gatewayUrl: c.cfg.gatewayUrl, programId: c.programId, sdk: c.sdk };
  const pricing = await readX402Pricing(c.connection, c.programId);
  const q = belowQuorum(b.minSignatures, pricing.minSigners);
  if ("reason" in q) {
    below.skipped = q.reason;
  } else {
    const plan = await planX402Round(ctx, boundSource(b), q.quorum);
    // Free dry run first: an open candle (or a fallback value) would fail the paid round, and a failed
    // round can still be charged.
    const pv = o.pay ? await previewBoundSource(c.cfg.gatewayUrl, b) : null;
    const refused = !o.pay
      ? `would pay ${formatUsdc(plan.priceAtomic)} USDC for a T=${q.quorum} round (pass --pay)`
      : pv && !pv.ok
        ? `nothing paid: ${pv.reason} (the market's candle must have closed)`
        : spendGate(c.cfg, false, plan.priceAtomic, 0n, q.quorum);
    if (refused) {
      below.skipped = refused;
    } else {
      const quote = await quoteX402Round(ctx, plan, c.owner);
      const paid = await payX402Round(ctx, quote, c.owner, await keypairMessageSigner(c.keypair.secretKey), c.cfg.maxRoundUsdc);
      o.log(`below-min-signatures: x402 round T=${q.quorum}: HTTP ${paid.http.status}, ${paid.charged ? `paid ${formatUsdc(paid.amountAtomic)} USDC` : "not charged"}`);
      if (paid.http.status !== 200 || !paid.attestation) below.skipped = `round failed: HTTP ${paid.http.status} ${paid.error ?? ""}`.trim();
      else Object.assign(below, await runCase(c, b, "below-min-signatures", "BelowMinSignatures", paid.attestation, o));
    }
  }
  if (below.skipped) o.log(`below-min-signatures: skipped: ${below.skipped}`);
  cases.push(below);

  const after = await readBindingAndMarket(c, o.market);
  o.log(`market after: ${after.m.resolved ? "RESOLVED (unexpected)" : "still unresolved"}`);
  return { cases, stillUnresolved: !after.m.resolved };
}
