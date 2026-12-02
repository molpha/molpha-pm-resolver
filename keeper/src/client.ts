import { readFileSync } from "node:fs";
import { AnchorProvider, Program, Wallet, web3, type Idl } from "@anchor-lang/core";
import { MolphaSDK, type MolphaSDKOptions } from "@molpha/sdk";
import { walletFromKeypairFile } from "@molpha/sdk/utils";
import type { Config } from "./config.js";
import { MOLPHA_IDL, MOLPHA_PROGRAM_ID, RESOLVER_IDL } from "./programs.js";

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

/** The resolver program client; with no keypair it can still build instructions and read accounts. */
export function resolverProgram(connection: web3.Connection, programId: string | null, keypair?: web3.Keypair): Program {
  const idl = { ...RESOLVER_IDL, address: programId ?? RESOLVER_IDL.address } as Idl;
  const provider = new AnchorProvider(connection, new Wallet(keypair ?? web3.Keypair.generate()), { commitment: "confirmed" });
  return new Program(idl, provider);
}

/** One client on the configured cluster, gateway and keypair. The keypair file is read, never printed. */
export function createClient(cfg: Config): Client {
  if (!cfg.keypairPath) throw new Error("set KEYPAIR_PATH to the cranker/payer keypair file");
  const secret = Uint8Array.from(JSON.parse(readFileSync(cfg.keypairPath, "utf8")) as number[]);
  const keypair = web3.Keypair.fromSecretKey(secret);
  const connection = new web3.Connection(cfg.rpcUrl, "confirmed");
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
