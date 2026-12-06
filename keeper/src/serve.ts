/**
 * The keeper as a long-running service: each pass resolves what is due (`tickDetailed`), then, with
 * SEED=1, opens the next market on each seeding rule (`seeder.ts`). For a supervisor that restarts it
 * (Docker `restart: unless-stopped`, systemd): a pass that hangs past TICK_TIMEOUT_SECS exits the
 * process, and every HTTP request has a timeout.
 *
 *   pnpm serve
 *
 * Env (on top of the keeper's, see cli.ts): PORT (health, default 8080), TICK_TIMEOUT_SECS (120),
 * SEED=1, FALLBACK_RESOLVER (pubkey, required with SEED=1; keep its key off this machine),
 * SEED_RULES (ids, default all), SEED_LIQUIDITY_MUSDC (50), SEED_MIN_SOL (0.3), SEED_MAX_PER_DAY (20),
 * SEED_DRY_RUN=1 (simulate creates only), SEED_FAUCET_URL, COLLATERAL_MINT.
 *
 * GET /healthz: 200 while passes complete without error, 503 once none has for 3 poll intervals
 * plus the pass deadline.
 */
import { createServer } from "node:http";
import { web3 } from "@anchor-lang/core";
import { createClient } from "./client.js";
import { formatUsdc, loadConfig, rpcHost } from "./config.js";
import { tickDetailed } from "./keeper.js";
import { rulesFromEnv, seedTick, type SeedOptions, type SeedStatus } from "./seeder.js";
import { StateFile } from "./state.js";

const MUSDC_DEVNET = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const PM_AMM_FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";

const cfg = loadConfig();
const num = (name: string, fallback: number) => {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return v;
};

// The Molpha SDK and the x402 helpers use the global fetch: give every request a deadline too.
const baseFetch = globalThis.fetch;
globalThis.fetch = (input, init) => baseFetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(cfg.fetchTimeoutMs) });

const c = createClient(cfg);
const state = new StateFile(cfg.statePath);
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);
const tickTimeoutSecs = num("TICK_TIMEOUT_SECS", 120);

const seeding = process.env.SEED === "1";
let seed: SeedOptions | null = null;
if (seeding) {
  const fallback = process.env.FALLBACK_RESOLVER?.trim();
  if (!fallback) throw new Error("SEED=1 needs FALLBACK_RESOLVER: the key that may settle a seeded market a day after nobody resolved it");
  seed = {
    rules: rulesFromEnv(process.env.SEED_RULES),
    fallback: new web3.PublicKey(fallback),
    collateralMint: new web3.PublicKey(process.env.COLLATERAL_MINT?.trim() || MUSDC_DEVNET),
    liquidityAtomic: BigInt(Math.round(num("SEED_LIQUIDITY_MUSDC", 50) * 1e6)),
    minLamports: Math.round(num("SEED_MIN_SOL", 0.3) * 1e9),
    maxPerDay: Math.floor(num("SEED_MAX_PER_DAY", 20)),
    faucetUrl: process.env.SEED_FAUCET_URL?.trim() || PM_AMM_FAUCET,
    dryRun: process.env.SEED_DRY_RUN === "1",
    log,
  };
  if (seed.fallback.equals(c.owner)) log("warning: FALLBACK_RESOLVER is this server's own key; a cold key is safer");
}
const seedStatus: SeedStatus = { createdToday: 0, day: "" };

const health = {
  startedAt: new Date().toISOString(),
  lastPassAt: 0,
  /** Last pass that completed without an error: what the health check reads. */
  lastOkAt: 0,
  lastPassMs: 0,
  lastError: null as string | null,
  lastOutcomes: {} as Record<string, string>,
};

const port = num("PORT", 8080);
createServer((req, res) => {
  if (req.url !== "/healthz" && req.url !== "/") {
    res.writeHead(404).end();
    return;
  }
  const staleAfterMs = (3 * cfg.pollSecs + tickTimeoutSecs) * 1000;
  const ok = health.lastOkAt > 0 && Date.now() - health.lastOkAt < staleAfterMs;
  const body = {
    ok,
    cranker: c.owner.toBase58(),
    resolver: c.resolver.programId.toBase58(),
    startedAt: health.startedAt,
    lastPassAt: health.lastPassAt ? new Date(health.lastPassAt).toISOString() : null,
    lastPassMs: health.lastPassMs,
    lastOkAt: health.lastOkAt ? new Date(health.lastOkAt).toISOString() : null,
    lastError: health.lastError,
    spentUsdc: formatUsdc(state.totalSpentAtomic()),
    spend: cfg.confirmSpend ? "on" : "off",
    outcomes: health.lastOutcomes,
    seeding: seed ? { rules: seed.rules.map((r) => r.id), dryRun: seed.dryRun, ...seedStatus } : null,
  };
  res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(body, null, 2));
}).listen(port, () => log(`health on :${port}/healthz`));

log(
  `serve: resolver ${c.resolver.programId.toBase58()}, rpc ${rpcHost(cfg.rpcUrl)}, gateway ${cfg.gatewayUrl}, ` +
    `cranker ${c.owner.toBase58()}, spend ${cfg.confirmSpend ? "ON" : "off"} (total ≤ ${formatUsdc(cfg.maxSpendUsdc)} USDC, ` +
    `spent ${formatUsdc(state.totalSpentAtomic())}), seeding ${seed ? `${seed.rules.map((r) => r.id).join(",")}${seed.dryRun ? " (dry run)" : ""}` : "off"}`,
);

let stop = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => (stop = true));

/** Runs `f`, or exits the process (for the supervisor to restart) if it takes longer than the pass deadline. */
async function withDeadline<T>(what: string, f: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>(() => {
    timer = setTimeout(() => {
      log(`${what} still running after ${tickTimeoutSecs} s: exiting for a restart`);
      process.exit(1);
    }, tickTimeoutSecs * 1000);
  });
  try {
    return await Promise.race([f(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

while (!stop) {
  const started = Date.now();
  let sleepSecs = cfg.pollSecs;
  try {
    const { outcomes, nextWindowAt } = await withDeadline("resolve pass", () => tickDetailed(c, state, { dryRun: false, log }));
    health.lastOutcomes = Object.fromEntries(Object.entries(outcomes).filter(([, o]) => o !== "already-resolved"));
    if (seed) await withDeadline("seed pass", () => seedTick(c, seed, seedStatus));
    // Wake at a closing window's start rather than up to POLL_SECS into it.
    if (nextWindowAt !== null) sleepSecs = Math.max(1, Math.min(sleepSecs, nextWindowAt - Math.floor(Date.now() / 1000)));
    health.lastError = null;
    health.lastOkAt = Date.now();
  } catch (e) {
    health.lastError = e instanceof Error ? e.message : String(e);
    log(`pass failed: ${health.lastError}`);
  }
  health.lastPassAt = Date.now();
  health.lastPassMs = health.lastPassAt - started;
  if (stop) break;
  await new Promise((r) => setTimeout(r, sleepSecs * 1000));
}
process.exit(0);
