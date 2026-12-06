/**
 * Keeps open markets on the list: for each rule, the next data point it names gets one market,
 * created by this process's key, unless one with that source and window already exists. Rules are
 * idempotent (the chain is the state), so a restart creates nothing twice.
 *
 * The threshold is the series' latest value as Molpha previews it now (the last closed candle, the
 * current supply), rounded to the rule's step: a market that opens near even odds.
 */
import { web3 } from "@anchor-lang/core";
import { compileTransaction, createKeyPairFromBytes, createSolanaRpc, getBase64EncodedWireTransaction, signTransaction } from "@solana/kit";
import {
  ata,
  buildSource,
  createMarketV1Message,
  dataPointTimes,
  depositLiquidityInstruction,
  describeParams,
  HL_CANDLE_CLOSE,
  HL_INTERVAL_MS,
  HL_OPEN_INTEREST,
  latestPublished,
  listAllBindings,
  marketAccounts,
  MIN_LEAD_SECS,
  normalizeParams,
  pmAmmProgram,
  previewSource,
  templateMarketSpec,
  TOKEN_SUPPLY,
  valueOf,
  type BindingView,
  type HlInterval,
  type MarketSpec,
  type TemplateParams,
} from "@molpha/pm-markets";
import type { Client } from "./client.js";

const HOUR = 3600;

/** One series to keep a market open on. */
export type SeedRule =
  | {
      id: string;
      kind: "candle";
      coin: string;
      interval: HlInterval;
      /** Only candles closing on a multiple of this many intervals (UTC), to space markets out. Default 1. */
      every?: number;
      /** Threshold rounding step, a decimal string. */
      step: string;
    }
  | {
      id: string;
      kind: "hourly";
      /** Template parameters without `hour`. */
      params: Record<string, unknown>;
      /** The UTC hour of day the value is read. */
      atHourUtc: number;
      step: string;
    };

/** The default rules: about 13 markets a day, at least one open on each line at any time. */
export const DEFAULT_RULES: SeedRule[] = [
  { id: "sol-1h", kind: "candle", coin: "SOL", interval: "1h", every: 3, step: "0.5" },
  { id: "btc-4h", kind: "candle", coin: "BTC", interval: "4h", step: "100" },
  { id: "eth-1d", kind: "candle", coin: "ETH", interval: "1d", step: "10" },
  { id: "usdc-supply-solana", kind: "hourly", params: { template: TOKEN_SUPPLY, chain: "solana", token: "USDC" }, atHourUtc: 18, step: "10000000" },
  { id: "btc-oi", kind: "hourly", params: { template: HL_OPEN_INTEREST, coin: "BTC" }, atHourUtc: 16, step: "100" },
];

/** `SEED_RULES=sol-1h,btc-oi` picks rules by id; unset or "default" means all of `DEFAULT_RULES`. */
export function rulesFromEnv(raw: string | undefined): SeedRule[] {
  const v = raw?.trim();
  if (!v || v === "default") return DEFAULT_RULES;
  const ids = v.split(",").map((s) => s.trim()).filter(Boolean);
  const unknown = ids.filter((id) => !DEFAULT_RULES.some((r) => r.id === id));
  if (unknown.length) throw new Error(`SEED_RULES: unknown rule ${unknown.join(", ")}; known: ${DEFAULT_RULES.map((r) => r.id).join(", ")}`);
  return DEFAULT_RULES.filter((r) => ids.includes(r.id));
}

/** The data point a rule opens next: the first one whose trading closes at least 15 minutes from now. */
export function nextTarget(rule: SeedRule, nowSecs: number): TemplateParams {
  const lead = MIN_LEAD_SECS + 300;
  if (rule.kind === "candle") {
    const len = HL_INTERVAL_MS[rule.interval];
    const every = rule.every ?? 1;
    let start = Math.floor((nowSecs * 1000) / len) * len;
    for (;;) {
      const close = start + len;
      if (close / 1000 >= nowSecs + lead && Math.floor(close / len) % every === 0) break;
      start += len;
    }
    return normalizeParams({ template: HL_CANDLE_CLOSE, coin: rule.coin, interval: rule.interval, candleStartMs: start });
  }
  let hour = Math.floor(nowSecs / 86_400) * 86_400 + rule.atHourUtc * HOUR;
  for (;;) {
    const p = normalizeParams({ ...rule.params, hour: new Date(hour * 1000).toISOString().slice(0, 13) });
    if (dataPointTimes(p).closesAt >= nowSecs + lead) return p;
    hour += 86_400;
  }
}

/** `value` (a decimal string) rounded to the nearest multiple of `step`, as a decimal string with the step's decimals. */
export function roundToStep(value: string, step: string): string {
  const dec = (x: string) => (x.split(".")[1] ?? "").length;
  const d = Math.max(dec(value), dec(step));
  const toInt = (x: string) => {
    const [i, f = ""] = x.split(".");
    return BigInt(i!) * 10n ** BigInt(d) + BigInt(f.padEnd(d, "0") || "0");
  };
  const st = toInt(step);
  if (st <= 0n) throw new Error(`step must be positive, got ${step}`);
  const r = ((toInt(value) + st / 2n) / st) * st;
  const sd = dec(step);
  const s = (r / 10n ** BigInt(d - sd)).toString().padStart(sd + 1, "0");
  return sd ? `${s.slice(0, -sd)}.${s.slice(-sd)}` : s;
}

/** A 32-byte value word as a decimal string with `decimals` places (non-negative values only). */
export function wordToDecimal(encodedHex: string, decimals: number): string {
  const n = BigInt(encodedHex.startsWith("0x") ? encodedHex : `0x${encodedHex}`);
  if (n >> 255n) throw new Error("negative reference value");
  const s = n.toString().padStart(decimals + 1, "0");
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}`.replace(/\.?0+$/, "") || "0" : s;
}

/** Whether a market on this spec already exists: same source, same window start, any creator. */
export function alreadyOpen(spec: Pick<MarketSpec, "source" | "observeAfter">, bindings: Pick<BindingView, "sourceId" | "observeAfter" | "status">[]): boolean {
  const id = spec.source.idHex.replace(/^0x/, "").toLowerCase();
  return bindings.some((b) => b.status !== "writing" && Buffer.from(b.sourceId).toString("hex") === id && b.observeAfter === (spec.observeAfter ?? 0));
}

export interface SeedOptions {
  rules: SeedRule[];
  fallback: web3.PublicKey;
  collateralMint: web3.PublicKey;
  /** mUSDC deposited as liquidity in the create transaction (atomic). */
  liquidityAtomic: bigint;
  /** Skip seeding while the key holds less SOL than this (lamports). */
  minLamports: number;
  /** Markets this process may create per UTC day. */
  maxPerDay: number;
  faucetUrl: string | null;
  /** Build and simulate, never send. */
  dryRun: boolean;
  log: (line: string) => void;
}

export interface SeedStatus {
  createdToday: number;
  day: string;
  lastCreated?: { market: string; name: string; at: string };
  lastFaucetAt?: number;
  lowSol?: boolean;
}

/** One seeding pass: at most one market per rule. Never throws for one rule's failure. */
export async function seedTick(c: Client, o: SeedOptions, status: SeedStatus): Promise<void> {
  const nowSecs = Math.floor(Date.now() / 1000);
  const day = new Date(nowSecs * 1000).toISOString().slice(0, 10);
  if (status.day !== day) {
    status.day = day;
    status.createdToday = 0;
  }
  const lamports = await c.connection.getBalance(c.owner, "confirmed");
  status.lowSol = lamports < o.minLamports;
  if (status.lowSol) {
    o.log(`seed: ${(lamports / 1e9).toFixed(3)} SOL left, below SEED_MIN_SOL; not creating markets`);
    return;
  }
  const bindings = await listAllBindings(c.connection, c.resolver.programId);
  for (const rule of o.rules) {
    if (status.createdToday >= o.maxPerDay) {
      o.log(`seed: SEED_MAX_PER_DAY (${o.maxPerDay}) reached for ${day}`);
      return;
    }
    try {
      const created = await seedRule(c, o, status, rule, bindings, nowSecs);
      if (created) status.createdToday += 1;
    } catch (e) {
      o.log(`seed ${rule.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

async function seedRule(c: Client, o: SeedOptions, status: SeedStatus, rule: SeedRule, bindings: BindingView[], nowSecs: number): Promise<boolean> {
  const params = nextTarget(rule, nowSecs);
  // A placeholder threshold is enough to learn the source and the window, which is what dedup compares.
  const probe = templateMarketSpec({ params, op: "gt", threshold: "0", fallbackResolver: o.fallback, collateralMint: o.collateralMint }, nowSecs);
  if (alreadyOpen(probe, bindings)) return false;

  const latest = latestPublished(params, nowSecs);
  if (!latest) throw new Error(`no earlier data point for ${describeParams(params)}`);
  const pv = await previewSource(c.cfg.gatewayUrl, buildSource(latest).bytes);
  if (!pv.ok) throw new Error(`reference value: ${pv.reason}`);
  const value = valueOf(params);
  const reference = wordToDecimal(pv.encoded, value.decimals);
  const threshold = roundToStep(reference, rule.step);
  const spec = templateMarketSpec(
    { params, op: "gt", threshold, fallbackResolver: o.fallback, collateralMint: o.collateralMint, minSignatures: 3 },
    nowSecs,
  );
  // A live template's source names no time: previewing it reads the value now.
  const ref = latest === params ? "now" : `latest ${describeParams(latest)}`;
  o.log(`seed ${rule.id}: "${spec.name}" (${ref} = ${reference})`);

  if (o.liquidityAtomic > 0n) await ensureCollateral(c, o, status);
  const extra = o.liquidityAtomic > 0n ? [await depositLiquidityInstruction(pmAmmProgram(c.connection), c.owner, spec.marketId, o.collateralMint, o.liquidityAtomic)] : [];
  const rpc = createSolanaRpc(c.cfg.rpcUrl);
  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const { message } = await createMarketV1Message(c.resolver, c.owner, spec, bh, extra);
  const signed = await signTransaction([await createKeyPairFromBytes(c.keypair.secretKey)], compileTransaction(message));
  const wire = getBase64EncodedWireTransaction(signed);
  const sim = await rpc.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed", sigVerify: true }).send();
  if (sim.value.err) {
    const tail = (sim.value.logs ?? []).slice(-3).join(" | ");
    throw new Error(`create simulation failed: ${JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))} ${tail}`);
  }
  if (o.dryRun) {
    o.log(`seed ${rule.id}: simulates clean (${sim.value.unitsConsumed} CU), dry run: not sent`);
    return false;
  }
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed", skipPreflight: true }).send();
  const conf = await c.connection.confirmTransaction({ signature, blockhash: bh.blockhash, lastValidBlockHeight: Number(bh.lastValidBlockHeight) }, "confirmed");
  if (conf.value.err) throw new Error(`create failed: ${JSON.stringify(conf.value.err)} (tx ${signature})`);
  const market = marketAccounts(c.resolver.programId, spec.marketId, o.collateralMint).market.toBase58();
  status.lastCreated = { market, name: spec.name, at: new Date().toISOString() };
  o.log(`seed ${rule.id}: CREATED ${market} tx ${signature}`);
  // So the next rule in this pass sees it (two rules never share a source, but a retry might).
  bindings.push({ sourceId: Uint8Array.from(Buffer.from(spec.source.idHex.replace(/^0x/, ""), "hex")), observeAfter: spec.observeAfter ?? 0, status: "live" } as BindingView);
  return true;
}

/** Tops the key up from pm-AMM's devnet faucet when its mUSDC is short, at most once an hour. */
async function ensureCollateral(c: Client, o: SeedOptions, status: SeedStatus): Promise<void> {
  const bal = await c.connection.getTokenAccountBalance(ata(c.owner, o.collateralMint), "confirmed").then(
    (r) => BigInt(r.value.amount),
    () => 0n,
  );
  if (bal >= o.liquidityAtomic) return;
  const now = Date.now();
  if (!o.faucetUrl) throw new Error(`mUSDC ${bal} below the liquidity and no SEED_FAUCET_URL`);
  if (status.lastFaucetAt && now - status.lastFaucetAt < HOUR * 1000) throw new Error("mUSDC short; faucet already asked this hour");
  status.lastFaucetAt = now;
  const r = await fetch(o.faucetUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: c.owner.toBase58() }) });
  const body = await r.text();
  if (!r.ok) throw new Error(`faucet HTTP ${r.status}: ${body.slice(0, 200)}`);
  o.log(`seed: faucet topped up mUSDC (${body.slice(0, 120)})`);
  // The faucet's transfer lands asynchronously: the next pass creates the market.
  throw new Error("waiting for the faucet's mUSDC to land");
}
