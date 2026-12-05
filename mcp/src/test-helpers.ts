/** Test harness: a fake cluster, market fixtures, and an in-memory MCP client. Not shipped. */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import anchor, { BorshAccountsCoder, web3, type Idl } from "@anchor-lang/core";
import {
  bindingPda,
  marketPda,
  MOLPHA_IDL,
  protocolConfigPda,
  registryPda,
  RESOLVER_PROGRAM_ID,
  summarize,
  templateMarketSpec,
  type BindingView,
  type MarketAccount,
  type MarketSummary,
} from "@molpha/pm-markets";
import { loadConfig } from "./config.js";
import { createContext, DEVNET_GENESIS, type Context, type LoadedMarket } from "./markets.js";
import { createServer } from "./server.js";

const BN = anchor.BN;
export const NOW = 1_796_400_000; // 2026-12-04 16:00:00 UTC, on the hour
export const MINT = new web3.PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
export const BLOCKHASH = "11111111111111111111111111111111";

export interface Recorded {
  sent: Uint8Array[];
  rpc: Array<{ method: string; params: unknown[] }>;
  gateway: Array<{ path: string; body: unknown }>;
}

async function protocolConfig(): Promise<Buffer> {
  const coder = new BorshAccountsCoder(MOLPHA_IDL as unknown as Idl);
  const u64 = (n: number) => new BN(n);
  return coder.encode("ProtocolConfig", {
    authority: web3.PublicKey.default,
    usdc_mint: MINT,
    reward_per_signature: u64(10_000),
    max_settlement_delay_seconds: u64(0),
    challenger_bounty_bps: 0,
    minimum_node_deposit: u64(0),
    withdrawal_cooldown_slots: u64(0),
    x402_round_base: u64(50_000),
    reward_liability: u64(0),
    min_signers: 3,
    epoch_len_seconds: u64(0),
    ticket_grace_seconds: u64(0),
    target_tickets_per_epoch: 0,
    min_availability_bps: 0,
    min_availability_samples: 0,
    protocol_fee_bps: 0,
    pool_liability: u64(0),
    protocol_reserved: u64(0),
    bump: 255,
  });
}

/** A connection on "devnet" that answers what the tools read (under `molphaProgram`), and records what they send. */
export async function fakeConnection(rec: Recorded, genesis = DEVNET_GENESIS, molphaProgram = new web3.PublicKey(MOLPHA_IDL.address)): Promise<web3.Connection> {
  const connection = new web3.Connection("http://rpc.test", "confirmed");
  const mint = Buffer.alloc(82);
  mint[44] = 6;
  const config = await protocolConfig();
  const configKey = protocolConfigPda(molphaProgram);
  // Registry v5 as devnet held it (2026-12-02), shared with the Rust suite and the package tests.
  const registry = JSON.parse(readFileSync(new URL("../../fixtures/molpha_registry_v5.json", import.meta.url), "utf8")) as { account: { data: [string, string] } };
  const registryKey = registryPda(5, molphaProgram);
  const info = (data: Buffer) => ({ data, owner: web3.SystemProgram.programId, lamports: 1, executable: false });
  Object.assign(connection, {
    getGenesisHash: async () => genesis,
    getAccountInfo: async (key: web3.PublicKey) =>
      info(key.equals(configKey) ? config : key.equals(registryKey) ? Buffer.from(registry.account.data[0], "base64") : mint),
    getMultipleAccountsInfo: async (keys: web3.PublicKey[]) => keys.map(() => null),
    getLatestBlockhash: async () => ({ blockhash: BLOCKHASH, lastValidBlockHeight: 1_000 }),
    getBlockHeight: async () => 10,
    getBalance: async () => 1_000_000_000,
    sendRawTransaction: async (wire: Uint8Array) => {
      rec.sent.push(Uint8Array.from(wire));
      return `sig-${rec.sent.length}`;
    },
    getSignatureStatuses: async () => ({ value: [{ confirmationStatus: "confirmed", err: null }] }),
  });
  return connection;
}

/** Routes fetch: JSON-RPC simulate on rpc.test (clean, 171k CU), and the gateway's source preview. */
export function stubFetch(rec: Recorded, preview: unknown = { value: { encoded: `0x${"00".repeat(29)}0a120c`, display: "65.998" } }): () => void {
  const real = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const u = String(url);
    if (u.startsWith("http://rpc.test")) {
      rec.rpc.push({ method: String(body.method), params: body.params as unknown[] });
      // Asked for account post-state (preview_market's cost): the wallet ends 0.031 SOL lighter.
      const wantsAccounts = Boolean((body.params as Array<{ accounts?: unknown }> | undefined)?.[1]?.accounts);
      const accounts = wantsAccounts ? { accounts: [{ lamports: 969_000_000 }] } : {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { value: { err: null, logs: ["Program log: ok"], unitsConsumed: 171_000, ...accounts } } }));
    }
    rec.gateway.push({ path: new URL(u).pathname, body });
    return new Response(JSON.stringify({ data: preview }), { status: 200 });
  }) as typeof fetch;
  return () => {
    globalThis.fetch = real;
  };
}

export interface Harness {
  ctx: Context;
  rec: Recorded;
  call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; value: Record<string, unknown> }>;
  toolNames(): Promise<string[]>;
  close(): Promise<void>;
  /** The market `readMarket` returns (null: not found). */
  market: LoadedMarket | null;
  /** What `listMarkets` returns (duplicate checks, list_markets). */
  markets: MarketSummary[];
}

export async function harness(env: Record<string, string> = {}, opts: { genesis?: string; now?: number } = {}): Promise<Harness> {
  const rec: Recorded = { sent: [], rpc: [], gateway: [] };
  const config = loadConfig({ SOLANA_RPC: "http://rpc.test", GATEWAY_ENDPOINTS: "http://gateway.test", ...env });
  const ctx = createContext(config);
  ctx.connection = await fakeConnection(rec, opts.genesis, config.molphaProgram);
  ctx.now = () => opts.now ?? NOW;
  ctx.sdk = {
    solana: { getRegistrySelectionConfig: async () => ({ registryVersion: 5, redundancyBuffer: 1 }) },
    gateway: { fetchGatewayInfo: async () => ({ gatewayAuthority: web3.PublicKey.default.toBase58() }) },
  };
  const h: Harness = {
    ctx,
    rec,
    market: null,
    markets: [],
    async call(name, args) {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as Array<{ text: string }>)[0]!.text;
      return { ok: !r.isError, value: JSON.parse(text) as Record<string, unknown> };
    },
    async toolNames() {
      return (await client.listTools()).tools.map((t) => t.name);
    },
    async close() {
      await client.close();
    },
  };
  ctx.readMarket = (async () => h.market) as Context["readMarket"];
  ctx.listMarkets = (async () => h.markets) as Context["listMarkets"];
  const server = createServer(ctx);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return h;
}

/**
 * A market as the chain would hold it: a template's source (SOL 1h close above 67.16), or, unpinned, the
 * same document with its time window renamed. `closesInSecs` is from NOW, rounded down to the hour.
 */
export function marketFixture(creator: web3.PublicKey, opts: { pinned: boolean; closesInSecs?: number; resolved?: "yes" | "no" }): LoadedMarket {
  const closes = Math.floor((NOW + (opts.closesInSecs ?? 7200)) / 3600) * 3600; // on the 1h grid
  const spec = templateMarketSpec(
    { coin: "SOL", interval: "1h", closesAt: closes, op: "gt", threshold: "67.16", fallbackResolver: creator, collateralMint: MINT, marketId: 7n },
    Math.min(NOW, closes - 3600 - 700),
  );
  const market = marketPda(spec.marketId);
  const preimage = opts.pinned ? spec.source.bytes : new TextEncoder().encode(new TextDecoder().decode(spec.source.bytes).replace("startTime", "endTime"));
  const binding: BindingView = {
    address: bindingPda(RESOLVER_PROGRAM_ID, market),
    market,
    creator,
    sourceId: spec.source.id,
    marketId: spec.marketId,
    endTs: spec.endTs,
    valueKind: "int256",
    ruleOp: "gt",
    ruleThreshold: spec.threshold,
    minSignatures: 3,
    observeAfter: spec.endTs + 60,
    observeBefore: 0,
    legacy: false,
    fallbackResolver: creator,
    fallbackAfter: spec.endTs + 60 + 86_400,
    status: "live",
    voidValues: [],
    preimage,
  };
  const account = {
    authority: creator,
    marketId: new BN(7),
    collateralMint: MINT,
    yesMint: web3.Keypair.generate().publicKey,
    noMint: web3.Keypair.generate().publicKey,
    vault: web3.Keypair.generate().publicKey,
    startTs: new BN(NOW - 60),
    endTs: new BN(spec.endTs),
    lZero: new BN(1),
    reserveYes: new BN(1),
    reserveNo: new BN(1),
    lastAccrualTs: new BN(NOW),
    resolved: Boolean(opts.resolved),
    winningSide: opts.resolved === "yes" ? 1 : opts.resolved === "no" ? 2 : 0,
    initialPriceBps: 5000,
    name: Array.from(Buffer.from(spec.name.padEnd(64, "\0"))),
  } as unknown as MarketAccount;
  return { summary: summarize(binding, account, NOW), binding, account };
}
