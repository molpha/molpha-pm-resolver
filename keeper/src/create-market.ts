/**
 * Create a resolver market on a Hyperliquid candle close, in one v1 transaction.
 *
 *   KEYPAIR_PATH=~/keys/creator.json pnpm create-market \
 *     --coin SOL --interval 1h --candle-start 2026-12-05T14:00:00Z \
 *     --op gt --threshold 140.25 --fallback <PUBKEY> [--liquidity 100] [--name "..."] [--send]
 *
 * Without --send it builds, signs and SIMULATES the transaction (free). With --send it sends it:
 * the creator pays the binding rent (~0.008 SOL), lends `rent_budget` (0.1 SOL, swept back after
 * pm-AMM's accounts are paid, ~0.04 SOL kept) and, with --liquidity, deposits that much mUSDC.
 *
 * Env: SOLANA_RPC_URL (devnet), KEYPAIR_PATH (creator, read and never printed), RESOLVER_PROGRAM_ID,
 * COLLATERAL_MINT (devnet mUSDC by default).
 */
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { web3 } from "@anchor-lang/core";
import { encodeInt256Decimal } from "@molpha/sdk";
import {
  compileTransaction,
  createKeyPairFromBytes,
  createSolanaRpc,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  signTransaction,
} from "@solana/kit";
import { resolverProgram } from "./client.js";
import { expandHome, rpcHost } from "./config.js";
import { ata, createMarketV1Message, depositLiquidityInstruction, marketAccounts, pmAmmProgram, type MarketSpec } from "@molpha/pm-markets";
import type { RuleOp } from "@molpha/pm-markets";
import { HL_INTERVAL_MS, hlCandleClose, type HlInterval } from "@molpha/pm-markets";

const MUSDC_DEVNET = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
/** Margin over pm-AMM's `end_ts > now + 300` for the time between building and landing. */
const MIN_LEAD_SECS = 600;

function arg(name: string): string | undefined {
  const a = process.argv.slice(2).find((x) => x === `--${name}` || x.startsWith(`--${name}=`));
  if (!a) return undefined;
  if (a.includes("=")) return a.slice(a.indexOf("=") + 1);
  const i = process.argv.indexOf(a);
  return process.argv[i + 1];
}
const need = (name: string) => arg(name) ?? (() => { throw new Error(`--${name} is required`); })();

export interface CreateOptions {
  coin: string;
  interval: HlInterval;
  candleStartMs: number;
  op: RuleOp;
  threshold: string;
  fallback: web3.PublicKey;
  name?: string;
  minSignatures: number;
  priceBps: number;
  marketId: bigint;
  collateralMint: web3.PublicKey;
  nowSecs: number;
}

/** The market spec for a Hyperliquid candle; throws on anything the program or pm-AMM would refuse. */
export function hlMarketSpec(o: CreateOptions): MarketSpec {
  const len = HL_INTERVAL_MS[o.interval];
  if (!len) throw new Error(`--interval must be one of ${Object.keys(HL_INTERVAL_MS).join(", ")}`);
  const endTs = (o.candleStartMs + len) / 1000;
  if (endTs < o.nowSecs + MIN_LEAD_SECS) {
    throw new Error(`the candle closes at ${new Date(endTs * 1000).toISOString()}: pick one closing at least ${MIN_LEAD_SECS} s from now`);
  }
  const rel = { gt: "above", gte: "at or above", lt: "below", lte: "at or below", eq: "exactly" }[o.op];
  return {
    marketId: o.marketId,
    endTs,
    source: hlCandleClose(o.coin, o.interval, o.candleStartMs),
    ruleOp: o.op,
    threshold: encodeInt256Decimal(o.threshold, 4),
    minSignatures: o.minSignatures,
    fallbackResolver: o.fallback,
    name: o.name ?? `${o.coin} ${o.interval} close ${rel} ${o.threshold}?`.slice(0, 64),
    initialPriceBps: o.priceBps,
    collateralMint: o.collateralMint,
  };
}

async function main() {
  const rpcUrl = process.env.SOLANA_RPC_URL?.trim() || "https://api.devnet.solana.com";
  const keypairPath = process.env.KEYPAIR_PATH?.trim();
  if (!keypairPath) throw new Error("set KEYPAIR_PATH to the creator keypair file");
  const secret = Uint8Array.from(JSON.parse(readFileSync(expandHome(keypairPath), "utf8")) as number[]);
  const creator = web3.Keypair.fromSecretKey(secret);
  const connection = new web3.Connection(rpcUrl, "confirmed");
  const program = resolverProgram(connection, process.env.RESOLVER_PROGRAM_ID?.trim() || null);
  const rpc = createSolanaRpc(rpcUrl);

  const startArg = need("candle-start");
  const candleStartMs = /^\d+$/.test(startArg) ? Number(startArg) * 1000 : Date.parse(startArg);
  if (!Number.isFinite(candleStartMs)) throw new Error(`--candle-start: not a time: ${startArg}`);
  const slot = await connection.getSlot("confirmed");
  const nowSecs = (await connection.getBlockTime(slot)) ?? Math.floor(Date.now() / 1000);
  const liquidity = arg("liquidity");
  const collateralMint = new web3.PublicKey(process.env.COLLATERAL_MINT?.trim() || MUSDC_DEVNET);
  const spec = hlMarketSpec({
    coin: arg("coin") ?? "SOL",
    interval: (arg("interval") ?? "1h") as HlInterval,
    candleStartMs,
    op: (arg("op") ?? "gt") as RuleOp,
    threshold: need("threshold"),
    fallback: new web3.PublicKey(need("fallback")),
    name: arg("name"),
    minSignatures: Number(arg("min-signatures") ?? 3),
    priceBps: Number(arg("price-bps") ?? 5000),
    marketId: arg("market-id") ? BigInt(arg("market-id")!) : randomBytes(8).readBigUInt64LE(),
    collateralMint,
    nowSecs,
  });
  const extra = liquidity
    ? [await depositLiquidityInstruction(pmAmmProgram(connection), creator.publicKey, spec.marketId, collateralMint, BigInt(Math.round(Number(liquidity) * 1e6)))]
    : [];

  const a = marketAccounts(program.programId, spec.marketId, collateralMint);
  console.log(`resolver ${program.programId.toBase58()} on ${rpcHost(rpcUrl)}`);
  console.log(`creator  ${creator.publicKey.toBase58()}`);
  console.log(`market   ${a.market.toBase58()} (id ${spec.marketId})  binding ${a.binding.toBase58()}`);
  console.log(`question "${spec.name}"`);
  console.log(`source   ${spec.source.idHex} (${spec.source.bytes.length} B), closes ${new Date(spec.endTs * 1000).toISOString()}`);
  if (liquidity) console.log(`liquidity ${liquidity} from ${ata(creator.publicKey, collateralMint).toBase58()}`);

  const { value: bh } = await rpc.getLatestBlockhash({ commitment: "confirmed" }).send();
  const { message, size } = await createMarketV1Message(program, creator.publicKey, spec, bh, extra);
  const signed = await signTransaction([await createKeyPairFromBytes(secret)], compileTransaction(message));
  const wire = getBase64EncodedWireTransaction(signed);
  console.log(`v1 transaction ${size} bytes`);

  if (!process.argv.includes("--send")) {
    const sim = await rpc.simulateTransaction(wire, { encoding: "base64", commitment: "confirmed", sigVerify: true }).send();
    const logs = sim.value.logs ?? [];
    console.log(`simulation: ${sim.value.err ? `FAILED ${JSON.stringify(sim.value.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}` : "ok"}, ${sim.value.unitsConsumed ?? "?"} CU`);
    for (const l of logs.slice(-12)) console.log(`  ${l}`);
    console.log("Simulated only. Re-run with --send to create the market.");
    if (sim.value.err) process.exitCode = 1;
    return;
  }
  const signature = await rpc.sendTransaction(wire, { encoding: "base64", preflightCommitment: "confirmed" }).send();
  console.log(`sent ${signature}; confirming…`);
  const conf = await connection.confirmTransaction({ signature, blockhash: bh.blockhash, lastValidBlockHeight: Number(bh.lastValidBlockHeight) }, "confirmed");
  if (conf.value.err) throw new Error(`transaction failed: ${JSON.stringify(conf.value.err)}`);
  console.log(`created: market ${a.market.toBase58()}, signature ${getSignatureFromTransaction(signed)}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
