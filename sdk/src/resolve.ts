import { type Program, web3 } from "@anchor-lang/core";
import type { CoalitionKey } from "@molpha/sdk";
import { coalitionKeyFor, toIdlAttestation, toIdlCoalitionKey, type GatewayAttestation } from "./attestation.js";
import { authPda, bindingPda, PM_AMM_PROGRAM_ID, registryPda, resolverProgram } from "./programs.js";
import { compileV0, type UnsignedTransaction } from "./tx.js";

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

/** The resolver error name in simulation logs (`Error Code: X`), if any. */
export function anchorErrorName(logs: string[]): string | undefined {
  for (const l of logs) {
    const m = /Error Code: (\w+)/.exec(l);
    if (m) return m[1];
  }
  return undefined;
}

/** `resolve` measured at ~78k CU on devnet (registry v5, 3 signers); the keeper's default. */
export const RESOLVE_CU_LIMIT = 250_000;

/**
 * `resolve` for a paid attestation as an unsigned v0 transaction, signed by the cranker alone (anyone
 * may crank). Reads the registry snapshot the round names, to compute the signers' coalition key.
 */
export async function buildResolve(
  connection: web3.Connection,
  resolver: web3.PublicKey | string,
  cranker: web3.PublicKey,
  market: web3.PublicKey,
  a: GatewayAttestation,
  opts: { computeUnitLimit?: number; priceMicroLamports?: number } = {},
): Promise<UnsignedTransaction & { registry: string }> {
  const registry = registryPda(a.payload.registryVersion);
  const info = await connection.getAccountInfo(registry, "confirmed");
  if (!info) throw new Error(`registry v${a.payload.registryVersion} is not on this cluster`);
  const ix = await resolveInstruction(resolverProgram(connection, resolver), cranker, market, a, coalitionKeyFor(info.data, a));
  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const budget = computeBudget(opts.computeUnitLimit ?? RESOLVE_CU_LIMIT, opts.priceMicroLamports ?? 0);
  return { ...compileV0(cranker, blockhash, [...budget, ix]), registry: registry.toBase58() };
}
