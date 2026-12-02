import { type Program, web3 } from "@anchor-lang/core";
import type { CoalitionKey } from "@molpha/sdk";
import { toIdlAttestation, toIdlCoalitionKey, type GatewayAttestation } from "./attestation.js";
import { authPda, bindingPda, PM_AMM_PROGRAM_ID, registryPda } from "./programs.js";

const COMPUTE_BUDGET = new web3.PublicKey("ComputeBudget111111111111111111111111111111");

/** `resolve(attestation, coalition_key)` with every account named, so building it reads nothing. */
export async function resolveInstruction(
  program: Program,
  cranker: web3.PublicKey,
  market: web3.PublicKey,
  a: GatewayAttestation,
  ck: CoalitionKey,
): Promise<web3.TransactionInstruction> {
  return program.methods
    .resolve!(toIdlAttestation(a), toIdlCoalitionKey(ck))
    .accountsStrict({
      cranker,
      binding: bindingPda(program.programId, market),
      auth: authPda(program.programId, market),
      market,
      registry: registryPda(a.payload.registryVersion),
      pmAmmProgram: PM_AMM_PROGRAM_ID,
    })
    .instruction();
}

export function computeBudget(limit: number, priceMicroLamports: number): web3.TransactionInstruction[] {
  const l = Buffer.alloc(5);
  l.writeUInt8(2, 0);
  l.writeUInt32LE(limit, 1);
  const out = [new web3.TransactionInstruction({ programId: COMPUTE_BUDGET, keys: [], data: l })];
  if (priceMicroLamports > 0) {
    const p = Buffer.alloc(9);
    p.writeUInt8(3, 0);
    p.writeBigUInt64LE(BigInt(priceMicroLamports), 1);
    out.push(new web3.TransactionInstruction({ programId: COMPUTE_BUDGET, keys: [], data: p }));
  }
  return out;
}

export interface SendResult {
  ok: boolean;
  signature?: string;
  logs: string[];
  error?: string;
  unitsConsumed?: number;
}

/** Simulates first (free) and sends only a transaction that simulated clean. */
export async function simulateAndSend(
  connection: web3.Connection,
  payer: web3.Keypair,
  instructions: web3.TransactionInstruction[],
  send: boolean,
): Promise<SendResult> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const msg = new web3.TransactionMessage({ payerKey: payer.publicKey, recentBlockhash: blockhash, instructions }).compileToLegacyMessage();
  const tx = new web3.VersionedTransaction(msg);
  tx.sign([payer]);
  const sim = await connection.simulateTransaction(tx, { sigVerify: true, commitment: "confirmed" });
  const logs = sim.value.logs ?? [];
  if (sim.value.err) return { ok: false, logs, error: JSON.stringify(sim.value.err), unitsConsumed: sim.value.unitsConsumed };
  if (!send) return { ok: true, logs, unitsConsumed: sim.value.unitsConsumed };
  const signature = await connection.sendTransaction(tx, { skipPreflight: true });
  const conf = await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
  if (conf.value.err) return { ok: false, signature, logs, error: JSON.stringify(conf.value.err) };
  return { ok: true, signature, logs, unitsConsumed: sim.value.unitsConsumed };
}

/** The resolver error name in simulation logs (`Error Code: X`), if any. */
export function anchorErrorName(logs: string[]): string | undefined {
  for (const l of logs) {
    const m = /Error Code: (\w+)/.exec(l);
    if (m) return m[1];
  }
  return undefined;
}
