/**
 * The keeper as a long-running service. One loop resolves what is due (`tickDetailed`); with SEED=1 a
 * second, independent loop opens the next market on each seeding rule (`seeder.ts`), so seeding never
 * delays a closing window. For a supervisor that restarts it (Docker `restart: unless-stopped`,
 * systemd): a resolve pass that hangs past TICK_TIMEOUT_SECS exits the process, a seed pass past
 * SEED_TIMEOUT_SECS restarts it between resolve passes, and every HTTP request has a timeout.
 *
 *   pnpm serve
 *
 * Env (on top of the keeper's, see cli.ts): PORT (health, default 8080), TICK_TIMEOUT_SECS (120),
 * SEED=1, FALLBACK_RESOLVER (pubkey, required with SEED=1; keep its key off this machine),
 * SEED_RULES (ids, default all), SEED_LIQUIDITY_MUSDC (50), SEED_MIN_SOL (0.3), SEED_MAX_PER_DAY (20),
 * SEED_DRY_RUN=1 (simulate creates only), SEED_POLL_SECS (60), SEED_TIMEOUT_SECS (600), SEED_FAUCET_URL,
 * COLLATERAL_MINT.
 *
 * GET /healthz: 503 when no resolve pass has completed for 3 poll intervals plus the pass deadline,
 * or when 3 passes in a row had a market end in error, round-failed or rejected; 200 otherwise.
 * Seeding is reported in the body but does not change the status.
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
const seedPollSecs = num("SEED_POLL_SECS", 60);
const seedTimeoutSecs = num("SEED_TIMEOUT_SECS", 600);

/** Outcomes that mean a market could not be handled, as opposed to "not yet" or "nothing to do". */
const FAILING: ReadonlySet<string> = new Set(["error", "round-failed", "rejected"]);
/** Passes in a row with a failing market before the health check reports it. */
const FAILING_PASSES_UNHEALTHY = 3;

const health = {
  startedAt: new Date().toISOString(),
  lastPassAt: 0,
  /** Last resolve pass that completed without throwing: the health check needs it to be recent. */
  lastOkAt: 0,
  lastPassMs: 0,
  lastError: null as string | null,
  lastOutcomes: {} as Record<string, string>,
  /** Resolve passes in a row in which some market had a failing outcome. */
  failingPasses: 0,
  seed: { lastPassAt: 0, lastOkAt: 0, lastPassMs: 0, lastError: null as string | null },
};

const port = num("PORT", 8080);
createServer((req, res) => {
  if (req.url !== "/healthz" && req.url !== "/") {
    res.writeHead(404).end();
    return;
  }
  const staleAfterMs = (3 * cfg.pollSecs + tickTimeoutSecs) * 1000;
  const fresh = health.lastOkAt > 0 && Date.now() - health.lastOkAt < staleAfterMs;
  const ok = fresh && health.failingPasses < FAILING_PASSES_UNHEALTHY;
  const iso = (ms: number) => (ms ? new Date(ms).toISOString() : null);
  const body = {
    ok,
    cranker: c.owner.toBase58(),
    resolver: c.resolver.programId.toBase58(),
    startedAt: health.startedAt,
    lastPassAt: iso(health.lastPassAt),
    lastPassMs: health.lastPassMs,
    lastOkAt: iso(health.lastOkAt),
    lastError: health.lastError,
    failingPasses: health.failingPasses,
    failing: Object.fromEntries(Object.entries(health.lastOutcomes).filter(([, o]) => FAILING.has(o))),
    spentUsdc: formatUsdc(state.totalSpentAtomic()),
    spend: cfg.confirmSpend ? "on" : "off",
    outcomes: health.lastOutcomes,
    seeding: seed
      ? {
          rules: seed.rules.map((r) => r.id),
          dryRun: seed.dryRun,
          ...seedStatus,
          lastPassAt: iso(health.seed.lastPassAt),
          lastPassMs: health.seed.lastPassMs,
          lastOkAt: iso(health.seed.lastOkAt),
          lastError: health.seed.lastError,
        }
      : null,
  };
  res.writeHead(ok ? 200 : 503, { "content-type": "application/json" }).end(JSON.stringify(body, null, 2));
}).listen(port, () => log(`health on :${port}/healthz`));

log(
  `serve: resolver ${c.resolver.programId.toBase58()}, rpc ${rpcHost(cfg.rpcUrl)}, gateway ${cfg.gatewayUrl}, ` +
    `cranker ${c.owner.toBase58()}, spend ${cfg.confirmSpend ? "ON" : "off"} (total ≤ ${formatUsdc(cfg.maxSpendUsdc)} USDC, ` +
    `spent ${formatUsdc(state.totalSpentAtomic())}), seeding ${seed ? `${seed.rules.map((r) => r.id).join(",")}${seed.dryRun ? " (dry run)" : ""}` : "off"}`,
);

let stop = false;
/** Sleeps that a stop signal cuts short, one per loop. */
const sleepers = new Set<() => void>();
const sleep = (secs: number) =>
  new Promise<void>((resolve) => {
    const done = () => (clearTimeout(t), sleepers.delete(done), resolve());
    const t = setTimeout(done, secs * 1000);
    sleepers.add(done);
  });
for (const sig of ["SIGINT", "SIGTERM"] as const)
  process.on(sig, () => {
    stop = true;
    for (const done of [...sleepers]) done();
  });

/** Set while a resolve pass runs, so a restart for a stuck seed pass waits for it to finish. */
let resolving = false;
let restartAfterPass = false;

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

/**
 * Seeding runs on its own schedule so it never holds up a resolve pass: a closing window is two
 * minutes, and a seed pass sends and confirms transactions. One pass at a time, so no rule is created
 * twice. A seed pass stuck past SEED_TIMEOUT_SECS restarts the process, but only between resolve passes.
 */
async function seedLoop(o: SeedOptions): Promise<void> {
  while (!stop) {
    const started = Date.now();
    const watchdog = setTimeout(() => {
      log(`seed pass still running after ${seedTimeoutSecs} s: restarting ${resolving ? "after the current resolve pass" : "now"}`);
      if (resolving) restartAfterPass = true;
      else process.exit(1);
    }, seedTimeoutSecs * 1000);
    try {
      await seedTick(c, o, seedStatus);
      health.seed.lastError = null;
      health.seed.lastOkAt = Date.now();
    } catch (e) {
      health.seed.lastError = e instanceof Error ? e.message : String(e);
      log(`seed pass failed: ${health.seed.lastError}`);
    } finally {
      clearTimeout(watchdog);
    }
    health.seed.lastPassAt = Date.now();
    health.seed.lastPassMs = health.seed.lastPassAt - started;
    if (!stop) await sleep(seedPollSecs);
  }
}

async function resolveLoop(): Promise<void> {
  while (!stop) {
    const started = Date.now();
    let sleepSecs = cfg.pollSecs;
    resolving = true;
    try {
      const { outcomes, nextWindowAt } = await withDeadline("resolve pass", () => tickDetailed(c, state, { dryRun: false, log }));
      health.lastOutcomes = Object.fromEntries(Object.entries(outcomes).filter(([, o]) => o !== "already-resolved"));
      health.failingPasses = Object.values(outcomes).some((o) => FAILING.has(o)) ? health.failingPasses + 1 : 0;
      // Wake at a closing window's start rather than up to POLL_SECS into it.
      if (nextWindowAt !== null) sleepSecs = Math.max(1, Math.min(sleepSecs, nextWindowAt - Math.floor(Date.now() / 1000)));
      health.lastError = null;
      health.lastOkAt = Date.now();
    } catch (e) {
      health.lastError = e instanceof Error ? e.message : String(e);
      log(`pass failed: ${health.lastError}`);
    } finally {
      resolving = false;
    }
    health.lastPassAt = Date.now();
    health.lastPassMs = health.lastPassAt - started;
    if (restartAfterPass) process.exit(1);
    if (stop) break;
    await sleep(sleepSecs);
  }
}

if (seed) {
  const o = seed;
  void seedLoop(o).catch((e) => {
    log(`seed loop crashed: ${e instanceof Error ? e.stack : String(e)}`);
    process.exit(1);
  });
}
await resolveLoop();
process.exit(0);
