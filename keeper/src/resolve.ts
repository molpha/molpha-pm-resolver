/** Simulate-then-send for the keeper's own keypair. The instruction builders live in `@molpha/pm-markets`. */
import { web3 } from "@anchor-lang/core";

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
