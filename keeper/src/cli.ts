/**
 * pnpm keeper [--once] [--dry-run] [--market=<pubkey>]
 *
 * Env: SOLANA_RPC_URL, GATEWAY_URL, KEYPAIR_PATH (cranker + x402 payer), CONFIRM_SPEND=1 to pay,
 * MAX_ROUND_USDC, MAX_ROUNDS_PER_MARKET, MAX_SPEND_USDC, POLL_SECS, KEEPER_STATE, RESOLVER_PROGRAM_ID.
 */
import { loadConfig, formatUsdc, rpcHost } from "./config.js";
import { createClient } from "./client.js";
import { tickDetailed } from "./keeper.js";
import { StateFile } from "./state.js";

const args = process.argv.slice(2);
const once = args.includes("--once");
const dryRun = args.includes("--dry-run");
const market = args.find((a) => a.startsWith("--market="))?.split("=")[1];

const cfg = loadConfig();
const c = createClient(cfg);
const state = new StateFile(cfg.statePath);
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

log(
  `keeper: resolver ${c.resolver.programId.toBase58()}, rpc ${rpcHost(cfg.rpcUrl)}, gateway ${cfg.gatewayUrl}, ` +
    `cranker ${c.owner.toBase58()}, spend ${cfg.confirmSpend ? "ON" : "off"} (round ≤ ${formatUsdc(cfg.maxRoundUsdc)}, ` +
    `≤ ${cfg.maxRoundsPerMarket}/market, total ≤ ${formatUsdc(cfg.maxSpendUsdc)}, spent ${formatUsdc(state.totalSpentAtomic())})` +
    (dryRun ? ", dry run" : ""),
);

let stop = false;
process.on("SIGINT", () => {
  stop = true;
});

for (;;) {
  let sleepSecs = cfg.pollSecs;
  try {
    const { outcomes, nextWindowAt } = await tickDetailed(c, state, { dryRun, market, log });
    if (Object.keys(outcomes).length === 0) log("no live bindings");
    // Wake at a closing window's start rather than up to POLL_SECS into it.
    if (nextWindowAt !== null) sleepSecs = Math.max(1, Math.min(sleepSecs, nextWindowAt - Math.floor(Date.now() / 1000)));
  } catch (e) {
    log(`tick failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (once || stop) break;
  await new Promise((r) => setTimeout(r, sleepSecs * 1000));
  if (stop) break;
}
