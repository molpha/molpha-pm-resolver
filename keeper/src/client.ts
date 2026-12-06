import { readFileSync } from "node:fs";
import { type Program, web3 } from "@anchor-lang/core";
import { MolphaSDK, type MolphaSDKOptions } from "@molpha/sdk";
import { walletFromKeypairFile } from "@molpha/sdk/utils";
import type { Config } from "./config.js";
import { MOLPHA_IDL, MOLPHA_PROGRAM_ID, resolverProgram } from "@molpha/pm-markets";

export { resolverProgram };

export interface Client {
  cfg: Config;
  sdk: MolphaSDK;
  connection: web3.Connection;
  keypair: web3.Keypair;
  owner: web3.PublicKey;
  /** The Molpha program (x402 pricing, registry). */
  programId: web3.PublicKey;
  resolver: Program;
}

/** One client on the configured cluster, gateway and keypair. The keypair file is read, never printed. */
export function createClient(cfg: Config): Client {
  if (!cfg.keypairPath) throw new Error("set KEYPAIR_PATH to the cranker/payer keypair file");
  const secret = Uint8Array.from(JSON.parse(readFileSync(cfg.keypairPath, "utf8")) as number[]);
  const keypair = web3.Keypair.fromSecretKey(secret);
  const connection = new web3.Connection(cfg.rpcUrl, {
    commitment: "confirmed",
    fetch: (input, init) => fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(cfg.fetchTimeoutMs) }),
  });
  const sdk = new MolphaSDK({
    connection,
    wallet: walletFromKeypairFile(cfg.keypairPath),
    endpoints: cfg.gatewayUrl,
    programId: MOLPHA_PROGRAM_ID.toBase58(),
    idl: MOLPHA_IDL as unknown as NonNullable<MolphaSDKOptions["idl"]>,
  });
  return {
    cfg,
    sdk,
    connection,
    keypair,
    owner: keypair.publicKey,
    programId: MOLPHA_PROGRAM_ID,
    resolver: resolverProgram(connection, cfg.resolverProgramId, keypair),
  };
}
