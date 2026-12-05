/**
 * pnpm adversarial --market=<pubkey> [--send] [--pay]
 *
 * Shows the program refusing genuine Molpha rounds that do not fit the market (see adversarial.ts).
 * Without --send it only simulates. With --send each failing `resolve` lands on-chain with preflight
 * skipped (a few thousand lamports of fees each). --pay buys the below-min round (one x402 round,
 * also needs CONFIRM_SPEND=1 and a price within MAX_ROUND_USDC).
 *
 * Env: SOLANA_RPC_URL, GATEWAY_URL, KEYPAIR_PATH (payer, read and never printed), RESOLVER_PROGRAM_ID.
 */
import { web3 } from "@anchor-lang/core";
import { createClient } from "./client.js";
import { loadConfig, rpcHost } from "./config.js";
import { runAdversarial } from "./adversarial.js";

const args = process.argv.slice(2);
const market = args.find((a) => a.startsWith("--market="))?.split("=")[1];
if (!market) throw new Error("--market=<pubkey> is required");

const cfg = loadConfig();
const c = createClient(cfg);
const log = (line: string) => console.log(line);
log(`resolver ${c.resolver.programId.toBase58()}, rpc ${rpcHost(cfg.rpcUrl)}, payer ${c.owner.toBase58()}`);

const out = await runAdversarial(c, {
  market: new web3.PublicKey(market),
  send: args.includes("--send"),
  pay: args.includes("--pay"),
  log,
});
const failed = out.cases.filter((k) => k.pass === false);
if (failed.length || !out.stillUnresolved) process.exitCode = 1;
