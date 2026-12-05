/**
 * pnpm migrate [--yes]
 *
 * After the upgrade that added `observe_before`: finds every binding still in the old layout and runs
 * `migrate_binding` on it. Without --yes it only simulates. Each migration pays 8 bytes of rent
 * (about 0.00006 SOL) from the keypair.
 *
 * Env: SOLANA_RPC_URL, KEYPAIR_PATH (payer, read and never printed), RESOLVER_PROGRAM_ID.
 */
import { createClient } from "./client.js";
import { loadConfig, rpcHost } from "./config.js";
import { migrateAll } from "./migrate.js";

const send = process.argv.slice(2).includes("--yes");
const cfg = loadConfig();
const c = createClient(cfg);
const log = (line: string) => console.log(line);
log(`resolver ${c.resolver.programId.toBase58()}, rpc ${rpcHost(cfg.rpcUrl)}, payer ${c.owner.toBase58()}${send ? "" : ", simulate only (--yes to send)"}`);
const out = await migrateAll(c, { send, log });
if (out.some((r) => r.result === "failed")) process.exitCode = 1;
