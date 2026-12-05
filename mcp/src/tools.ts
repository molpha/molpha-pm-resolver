import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { web3 } from "@anchor-lang/core";
import {
  attestationFrom,
  boundSource,
  buildCreateMarket,
  buildRedeem,
  buildResolve,
  buildTrade,
  DEFAULT_MIN_SIGNATURES,
  evaluateRule,
  fromBase64,
  BLS_SERIES,
  buildSource,
  checkBinding,
  CPI_RELEASES,
  describeParams,
  FOMC_MEETINGS,
  HL_CANDLE_CLOSE,
  HL_INTERVAL_MS,
  latestPublished,
  OVERNIGHT_RATES,
  recognizeSource,
  TEMPLATE_IDS,
  TENORS,
  keypairMessageSigner,
  MARKET_INTERVALS,
  MAX_HORIZON_SECS,
  MIN_FALLBACK_DELAY_SECS,
  MIN_LEAD_SECS,
  MIN_SETTLE_SECS,
  MIN_SIGNATURES_FLOOR,
  nextCandleStart,
  payX402Round,
  planX402Round,
  PM_AMM_PROGRAM_ID,
  previewBoundSource,
  previewSource,
  quoteTrade,
  quoteX402Round,
  readPosition,
  readResolution,
  RULE_LABEL,
  RULE_OPS,
  RULE_SYMBOL,
  TEMPLATES,
  templateMarketSpec,
  toBase64,
  type GatewayAttestation,
  type MarketSpec,
  type MarketSummary,
  type TemplateParams,
  type UnsignedTransaction,
} from "@molpha/pm-markets";
import { formatInt256Decimal, hexToBytes } from "@molpha/sdk";
import { z } from "zod";
import {
  asUsdcAtomic,
  checkAmountCap,
  checkCreateCap,
  checkDeployment,
  checkRound,
  checkRoundSpend,
  createsToday,
  fromAtomic,
  iso,
  loadMarket,
  MarketError,
  mintDecimals,
  notResolvable,
  windowClosed,
  PREPARED_TTL_MS,
  pubkey,
  recordRoundSpend,
  rememberPrepared,
  requirePinned,
  resolveQuorum,
  roundSpendToday,
  sendAndConfirm,
  signLocally,
  simulateWire,
  takePrepared,
  toAtomic,
  x402Context,
  type Context,
  type LoadedMarket,
} from "./markets.js";
import { toolHandler } from "./result.js";

/** The default template, for callers that name none. */
export const TEMPLATE_ID = HL_CANDLE_CLOSE;

// ---- Schemas -------------------------------------------------------------------------------------

const marketStatus = z.enum(["trading", "settling", "resolvable", "closed", "resolved"]);

export const marketSummarySchema = () =>
  z.object({
    market: z.string().describe("pm-AMM market address: what every market tool takes."),
    marketId: z.string(),
    name: z.string(),
    binding: z.string().describe("The resolver's binding account for this market."),
    creator: z.string(),
    status: marketStatus.describe("trading: open. settling: closed, waiting for observe_after. resolvable: a round signed now may settle it. closed: its closing window passed unresolved; only the fallback resolver can settle it. resolved: settled."),
    resolved: z.boolean(),
    winningSide: z.enum(["yes", "no"]).nullable(),
    yesPrice: z.number().describe("Mid YES price 0..1 at the last accrual; the implied probability."),
    endTs: z.number().int().describe("Trading closes, unix seconds."),
    observeAfter: z.number().int().describe("A resolving round must be signed at or after this, unix seconds."),
    observeBefore: z
      .number()
      .int()
      .describe("0: no closing window (a dated data point). Otherwise a resolving round must be signed at or before this, unix seconds (a live value read at one hour); after it only the fallback resolver can settle."),
    fallbackAfter: z.number().int().describe("From this time the fallback resolver may settle either side, unix seconds."),
    fallbackResolver: z.string().nullable(),
    collateralMint: z.string(),
    yesMint: z.string(),
    noMint: z.string(),
    rule: z.string().describe("The settlement rule, e.g. `value > 67.16` (the template's value, e.g. a candle close): YES when it holds."),
    ruleOp: z.enum(["gt", "gte", "lt", "lte", "eq"]),
    threshold: z.string(),
    minSignatures: z.number().int(),
    sourceId: z.string(),
    template: z.string().nullable().describe("The template the bound source re-derives from, or null."),
    templateParams: z.record(z.unknown()).nullable(),
    pinned: z.boolean().describe("True when the source is a template's, byte for byte, and trading closes by the time its data point is fixed. Trade, resolve and redeem refuse a market that is not."),
    issues: z.array(z.string()).describe("Why pinned is false."),
  });

const simulationSchema = () =>
  z.object({ ok: z.boolean(), error: z.unknown().optional(), unitsConsumed: z.number().int().optional(), logs: z.array(z.string()).describe("The last program log lines.") });

const transactionSummary = () => z.object({ version: z.union([z.literal("legacy"), z.literal(0), z.literal(1)]), size: z.number().int(), signers: z.array(z.string()) });

const unsignedSchema = () =>
  z.object({
    transaction: z.string().describe("Base64 wire bytes with empty signature slots. Sign with the wallet in `signers` (any Solana wallet; v1 for create_market), then pass the signed base64 to send_market_transaction."),
    signers: z.array(z.string()),
    version: z.union([z.literal("legacy"), z.literal(0), z.literal(1)]),
    expiresAt: z.string().describe("send_market_transaction accepts it until then (and the blockhash expires about a minute after it was built)."),
  });

const positionSchema = () =>
  z.object({
    owner: z.string(),
    collateral: z.string().describe("Collateral (USDC) balance, decimal."),
    yes: z.string().describe("YES shares, decimal."),
    no: z.string().describe("NO shares, decimal."),
  });

const modeSchema = z.enum(["local", "unsigned"]).describe("local: this server's OWNER_KEYPAIR signed (or would sign). unsigned: the transaction is returned for `owner` to sign.");
const marketInput = z.string().describe("pm-AMM market address (list_markets `market`).");
const dryRunInput = z.boolean().optional().describe("true: build and simulate, sign and pay nothing. Forced when the server runs with MOLPHA_DRY_RUN.");
const ownerInput = z
  .string()
  .optional()
  .describe("Wallet that signs. Omit to use this server's OWNER_KEYPAIR. Another wallet (or no OWNER_KEYPAIR) gets an unsigned transaction to sign and pass to send_market_transaction.");

// ---- Helpers -------------------------------------------------------------------------------------

type Signing = { mode: "local"; wallet: web3.PublicKey; signer: web3.Keypair } | { mode: "unsigned"; wallet: web3.PublicKey };

/** Who signs: the local signer, or an outside wallet (`owner`) that gets the unsigned transaction. */
function signingFor(ctx: Context, owner: string | undefined): Signing {
  if (owner) {
    const wallet = pubkey(owner, "owner");
    if (ctx.signer?.publicKey.equals(wallet)) return { mode: "local", wallet, signer: ctx.signer };
    return { mode: "unsigned", wallet };
  }
  if (ctx.signer) return { mode: "local", wallet: ctx.signer.publicKey, signer: ctx.signer };
  throw new MarketError("owner_required", "This server has no OWNER_KEYPAIR. Pass `owner` (the wallet that will sign) to get an unsigned transaction.");
}

/** MOLPHA_DRY_RUN makes every write a dry run; asking for a live one then is an error, not a silent preview. */
function dryRunOf(ctx: Context, requested: boolean | undefined): boolean {
  if (ctx.config.dryRunLocked && requested === false) {
    throw new MarketError("dry_run_locked", "This server runs with MOLPHA_DRY_RUN: write tools only build and simulate. Omit dryRun or pass true.");
  }
  return ctx.config.dryRunLocked || requested === true;
}

const txSummary = (tx: UnsignedTransaction) => ({ version: tx.version, size: tx.size, signers: tx.signers });

/**
 * The end of every write: simulate on a dry run; sign and send with the local signer; or simulate, remember
 * and return the unsigned transaction for an outside wallet.
 */
async function finish(
  ctx: Context,
  s: Signing,
  dryRun: boolean,
  action: string,
  tx: UnsignedTransaction,
  summary: Record<string, unknown>,
  beforeSend?: () => void,
): Promise<{ mode: "local" | "unsigned"; dryRun: boolean; transaction: ReturnType<typeof txSummary>; simulation?: Awaited<ReturnType<typeof simulateWire>>; signature?: string; unsigned?: z.infer<ReturnType<typeof unsignedSchema>> }> {
  const base = { mode: s.mode, dryRun, transaction: txSummary(tx) };
  if (dryRun) return { ...base, simulation: await simulateWire(ctx.connection, tx.unsignedWire) };
  if (s.mode === "unsigned") {
    rememberPrepared(action, tx, summary);
    return {
      ...base,
      simulation: await simulateWire(ctx.connection, tx.unsignedWire),
      unsigned: { transaction: toBase64(tx.unsignedWire), signers: tx.signers, version: tx.version, expiresAt: new Date(Date.now() + PREPARED_TTL_MS).toISOString() },
    };
  }
  beforeSend?.();
  const signature = await sendAndConfirm(ctx.connection, await signLocally(s.signer, tx), action);
  return { ...base, signature };
}

const writeOutput = {
  mode: modeSchema,
  dryRun: z.boolean(),
  transaction: transactionSummary(),
  simulation: simulationSchema().optional(),
  signature: z.string().optional().describe("Local mode, live: the sent transaction."),
  unsigned: unsignedSchema().optional(),
};

async function displayPosition(ctx: Context, owner: web3.PublicKey, m: LoadedMarket) {
  const p = await readPosition(ctx.connection, owner, m.account);
  const decimals = await mintDecimals(ctx.connection, m.account.collateralMint);
  const shares = await mintDecimals(ctx.connection, m.account.yesMint);
  return { owner: p.owner, collateral: fromAtomic(BigInt(p.collateral), decimals), yes: fromAtomic(BigInt(p.yes), shares), no: fromAtomic(BigInt(p.no), shares) };
}

const deployment = (ctx: Context) => ({
  resolverProgram: ctx.config.resolverProgram.toBase58(),
  pmAmmProgram: PM_AMM_PROGRAM_ID.toBase58(),
  collateralMint: ctx.config.collateralMint.toBase58(),
  molphaProgram: ctx.config.molphaProgram.toBase58(),
  gateway: ctx.config.gatewayUrl,
});

const caps = (ctx: Context) => ({
  maxTradeUsdc: fromAtomic(ctx.config.maxTradeAtomic, 6),
  maxLiquidityUsdc: fromAtomic(ctx.config.maxLiquidityAtomic, 6),
  maxCreatesPerDay: ctx.config.maxCreatesPerDay,
  createsToday: createsToday(),
  maxRoundPriceUsdc: fromAtomic(ctx.config.maxRoundPriceAtomic, 6),
  maxRoundSpendPerDayUsdc: fromAtomic(ctx.config.maxRoundSpendPerDayAtomic, 6),
  roundSpendTodayUsdc: fromAtomic(roundSpendToday(), 6),
  appliesTo: "local mode only: an outside wallet decides for itself.",
});

// ---- Read tools ----------------------------------------------------------------------------------

const templatesOutput = z.object({
  templates: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      family: z.string(),
      value: z.object({ type: z.string(), decimals: z.number().int(), unit: z.string() }),
      params: z.array(z.object({ name: z.string(), description: z.string(), values: z.array(z.string()).optional() })),
    }),
  ),
  rules: z.object({
    intervals: z.array(z.string()),
    ops: z.array(z.object({ op: z.string(), meaning: z.string() })),
    minLeadSecs: z.number().int(),
    maxHorizonSecs: z.number().int(),
    minSignatures: z.object({ floor: z.number().int(), default: z.number().int(), max: z.number().int() }),
    initialYesPct: z.object({ min: z.number(), max: z.number(), default: z.number() }),
    settleDelaySecs: z.number().int().describe("observe_after is at least close + this; templates whose value is published later (BLS, Fed, H.15, SOFR) set it to the publication time. preview_market shows each market's times."),
    fallbackDelaySecs: z.number().int().describe("fallback_after is at least observe_after + this (3 days for BLS and rates templates)."),
    calendars: z.object({
      cpiReleases: z.record(z.string()).describe("BLS CPI release date (08:30 ET) by reference month."),
      fomcMeetings: z.array(z.string()).describe("Last day of each scheduled FOMC meeting (statement 14:00 ET)."),
    }),
  }),
  deployment: z.object({ resolverProgram: z.string(), pmAmmProgram: z.string(), collateralMint: z.string(), molphaProgram: z.string(), gateway: z.string() }),
  signer: z.string().nullable().describe("This server's OWNER_KEYPAIR address, or null (write tools then need `owner`)."),
  dryRunLocked: z.boolean(),
  caps: z.object({
    maxTradeUsdc: z.string(),
    maxLiquidityUsdc: z.string(),
    maxCreatesPerDay: z.number().int(),
    createsToday: z.number().int(),
    maxRoundPriceUsdc: z.string(),
    maxRoundSpendPerDayUsdc: z.string(),
    roundSpendTodayUsdc: z.string(),
    appliesTo: z.string(),
  }),
});

function registerListMarketTemplates(server: McpServer, ctx: Context): void {
  server.registerTool(
    "list_market_templates",
    {
      title: "List prediction-market templates",
      description:
        "The templates create_market builds markets from (Hyperliquid candle closes, funding rates and open interest; the BLS CPI-U index and CPI inflation; the Fed funds target after an FOMC meeting; Treasury yields; SOFR and EFFR), the release calendars they use, the limits a new market must meet, this server's deployment, signer and caps. A dated template's source names one exact data point, so the outcome cannot depend on when the market is resolved; a live template (open interest) reads the value at one hour and the market only accepts a round signed within 2 minutes after it. Trading stops before the value can be known. Read only.",
      inputSchema: {},
      outputSchema: templatesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    toolHandler(templatesOutput, async () => {
      await checkDeployment(ctx);
      return {
        templates: TEMPLATES.map((t) => ({ ...t, value: { ...t.value }, params: t.params.map((p) => ({ ...p, ...(p.values ? { values: [...p.values] } : {}) })) })),
        rules: {
          intervals: [...MARKET_INTERVALS],
          ops: RULE_OPS.map((op) => ({ op, meaning: RULE_LABEL[op] })),
          minLeadSecs: MIN_LEAD_SECS,
          maxHorizonSecs: MAX_HORIZON_SECS,
          minSignatures: { floor: MIN_SIGNATURES_FLOOR, default: DEFAULT_MIN_SIGNATURES, max: 64 },
          initialYesPct: { min: 1, max: 99, default: 50 },
          settleDelaySecs: MIN_SETTLE_SECS,
          fallbackDelaySecs: MIN_FALLBACK_DELAY_SECS,
          calendars: { cpiReleases: { ...CPI_RELEASES }, fomcMeetings: [...FOMC_MEETINGS] },
        },
        deployment: deployment(ctx),
        signer: ctx.signer?.publicKey.toBase58() ?? null,
        dryRunLocked: ctx.config.dryRunLocked,
        caps: caps(ctx),
      };
    }),
  );
}

const listOutput = z.object({ resolverProgram: z.string(), count: z.number().int(), markets: z.array(marketSummarySchema()) });

function registerListMarkets(server: McpServer, ctx: Context): void {
  server.registerTool(
    "list_markets",
    {
      title: "List prediction markets",
      description:
        "Live pm-AMM markets bound to the Molpha resolver, newest close first: status, YES price, rule, close and resolvable-from times, and whether each is pinned (its source is a template's, so the outcome is fixed by one data point in time). Read only.",
      inputSchema: {
        status: marketStatus.optional().describe("Only markets in this status."),
        pinnedOnly: z.boolean().optional().describe("Only pinned markets (the ones the write tools accept). Default false."),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50."),
      },
      outputSchema: listOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    toolHandler(listOutput, async (args: { status?: MarketSummary["status"]; pinnedOnly?: boolean; limit?: number }) => {
      await checkDeployment(ctx);
      const all = await ctx.listMarkets(ctx.connection, ctx.config.resolverProgram, ctx.now());
      const picked = all.filter((m) => (!args.status || m.status === args.status) && (!args.pinnedOnly || m.pinned));
      return { resolverProgram: ctx.config.resolverProgram.toBase58(), count: picked.length, markets: picked.slice(0, args.limit ?? 50) };
    }),
  );
}

const resolutionSchema = () =>
  z.object({
    kind: z.enum(["molpha", "fallback"]),
    signature: z.string(),
    blockTime: z.number().int().nullable(),
    side: z.enum(["yes", "no"]),
    sourceId: z.string().optional(),
    value: z.string().optional().describe("Hex of the signed 32-byte value."),
    timestampMs: z.string().optional(),
    registryVersion: z.number().int().optional(),
    signaturesRequired: z.number().int().optional(),
    cranker: z.string().optional(),
    resolver: z.string().optional(),
  });

const describeOutput = z.object({
  market: marketSummarySchema(),
  closesAt: z.string(),
  resolvableFrom: z.string(),
  resolvableUntil: z.string().optional().describe("Live templates only: the last second a resolving round may be signed at."),
  resolvableNow: z.boolean(),
  notResolvableReason: z.string().optional(),
  source: z.record(z.unknown()).describe("The bound source document; its hash is the market's sourceId. A resolving round runs on exactly this."),
  signaturesRequiredToResolve: z.number().int().describe("The quorum a resolving round must be bought at: the market's minSignatures, at least the protocol's x402 minimum."),
  position: positionSchema().optional(),
  resolution: resolutionSchema().nullable().optional(),
});

function registerDescribeMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "describe_market",
    {
      title: "Describe a prediction market",
      description:
        "One market: its rule, the bound source document and the quorum a resolving round needs (pass both to @molpha/mcp's execute_x402_round to buy the round there), whether it is pinned, YES price, close and resolvable-from times, the settling event once resolved, and a wallet's position (`owner`, or this server's signer). Read only.",
      inputSchema: { market: marketInput, owner: z.string().optional().describe("Wallet whose position to include. Default: this server's signer, if any.") },
      outputSchema: describeOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    toolHandler(describeOutput, async (args: { market: string; owner?: string }) => {
      await checkDeployment(ctx);
      const m = await loadMarket(ctx, args.market);
      const owner = args.owner ? pubkey(args.owner, "owner") : ctx.signer?.publicKey;
      const why = notResolvable(m, ctx.now());
      return {
        market: m.summary,
        closesAt: iso(m.summary.endTs),
        resolvableFrom: iso(m.summary.observeAfter),
        ...(m.summary.observeBefore ? { resolvableUntil: iso(m.summary.observeBefore) } : {}),
        resolvableNow: why === null,
        ...(why ? { notResolvableReason: why } : {}),
        source: JSON.parse(new TextDecoder().decode(m.binding.preimage)) as Record<string, unknown>,
        signaturesRequiredToResolve: await resolveQuorum(ctx, m),
        ...(owner ? { position: await displayPosition(ctx, owner, m) } : {}),
        ...(m.summary.resolved ? { resolution: await readResolution(ctx.connection, m.binding.address) } : {}),
      };
    }),
  );
}

const tradeInputs = {
  market: marketInput,
  side: z.enum(["yes", "no"]),
  mode: z.enum(["buy", "sell"]).describe("buy: spend collateral for shares. sell: spend shares for collateral."),
  amount: z.string().describe('What is spent, decimal: USDC on a buy, shares on a sell. E.g. "5".'),
};

interface TradeArgs {
  market: string;
  side: "yes" | "no";
  mode: "buy" | "sell";
  amount: string;
}

async function quoteFor(ctx: Context, m: LoadedMarket, args: TradeArgs, owner: web3.PublicKey) {
  const decimals = await mintDecimals(ctx.connection, args.mode === "buy" ? m.account.collateralMint : m.account.yesMint);
  const outDecimals = await mintDecimals(ctx.connection, args.mode === "buy" ? m.account.yesMint : m.account.collateralMint);
  const amountIn = toAtomic(args.amount, decimals, "amount");
  if (amountIn === 0n) throw new MarketError("invalid_input", "amount must be more than 0");
  const q = await quoteTrade(ctx.connection, m.account, { owner, market: m.binding.market, side: args.side, mode: args.mode, amountIn }, ctx.now());
  return { amountIn, decimals, outDecimals, q };
}

const quoteOutput = z.object({
  market: z.string(),
  side: z.enum(["yes", "no"]),
  mode: z.enum(["buy", "sell"]),
  amountIn: z.string(),
  expectedOut: z.string().describe("Shares on a buy, USDC on a sell, decimal, after the swap fee."),
  method: z.enum(["simulation", "estimate"]).describe("simulation: this wallet's swap was simulated. estimate: pm-AMM's client-side math."),
  feeBps: z.number().int(),
  yesPrice: z.number(),
  pinned: z.boolean(),
});

function registerQuoteMarketTrade(server: McpServer, ctx: Context): void {
  server.registerTool(
    "quote_market_trade",
    {
      title: "Quote a prediction-market trade",
      description:
        "Expected output and fee for buying or selling YES/NO shares of one market. With a wallet (`owner`, or this server's signer) the swap is simulated; otherwise pm-AMM's estimate is used. Read only.",
      inputSchema: { ...tradeInputs, owner: z.string().optional().describe("Wallet to simulate as. Default: this server's signer.") },
      outputSchema: quoteOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    toolHandler(quoteOutput, async (args: TradeArgs & { owner?: string }) => {
      await checkDeployment(ctx);
      const m = await loadMarket(ctx, args.market);
      const owner = args.owner ? pubkey(args.owner, "owner") : (ctx.signer?.publicKey ?? web3.PublicKey.default);
      const { amountIn, decimals, outDecimals, q } = await quoteFor(ctx, m, args, owner);
      return {
        market: m.summary.market,
        side: args.side,
        mode: args.mode,
        amountIn: fromAtomic(amountIn, decimals),
        expectedOut: fromAtomic(q.expectedOut, outDecimals),
        method: q.method,
        feeBps: q.feeBps,
        yesPrice: m.summary.yesPrice,
        pinned: m.summary.pinned,
      };
    }),
  );
}

// ---- Write tools ---------------------------------------------------------------------------------

export const createInputs = {
  template: z.enum(TEMPLATE_IDS).optional().describe("The data point the market settles on (list_market_templates). Default hl.candle.close@1. Each template takes its own parameters below."),
  coin: z.string().optional().describe("hl.candle.close@1, hl.funding@1, hl.openInterest@1: Hyperliquid perp name, SOL, BTC or ETH."),
  interval: z.enum(MARKET_INTERVALS).optional().describe("hl.candle.close@1: candle length. The market settles on this candle's close."),
  closesAt: z
    .union([z.number().int(), z.string()])
    .optional()
    .describe("hl.candle.close@1: when the candle closes (and trading stops): unix seconds or an ISO 8601 time, on the interval grid (e.g. 15:00Z for 1h). Omit for the next candle that closes at least 10 minutes from now."),
  hour: z.string().optional().describe("hl.funding@1: the UTC hour the funding payment is made at, YYYY-MM-DDTHH; 2026-12-10T00 is the payment at 00:00 for 23:00-00:00. hl.openInterest@1, token.supply@1, sky.savingsRate@1: the UTC hour the value is read at; trading closes a minute before it and a round counts only within its 2-minute window (from the hour, or 20 minutes after it for Ethereum reads, which see the finalized block 20 minutes back)."),
  chain: z.enum(["solana", "ethereum"]).optional().describe("token.supply@1: the chain whose supply is read."),
  token: z.string().optional().describe("token.supply@1: USDC, USDT or PYUSD on solana; USDC, USDT, USDS or USDe on ethereum. Holders can burn every token here except Ethereum USDC and USDT, which lowers the supply even after trading closes."),
  product: z.enum(["susds", "sdai"]).optional().describe("sky.savingsRate@1: susds (Sky Savings Rate) or sdai (DAI Savings Rate)."),
  series: z.enum(Object.keys(BLS_SERIES) as [keyof typeof BLS_SERIES]).optional().describe("bls.value@1: cpi (CPI-U index level), the only series."),
  month: z.string().optional().describe("bls.value@1, bls.cpiYoy@1: the reference month, YYYY-MM (one with a scheduled release, see calendars)."),
  meeting: z.string().optional().describe("fed.target@1: last day of a scheduled FOMC meeting, YYYY-MM-DD (see calendars)."),
  bound: z.enum(["upper", "lower"]).optional().describe("fed.target@1: upper or lower bound of the target range."),
  tenor: z.enum(TENORS).optional().describe("treasury.yield@1: 1M to 30Y."),
  rate: z.enum(OVERNIGHT_RATES).optional().describe("rates.overnight@1: sofr or effr."),
  date: z.string().optional().describe("treasury.yield@1, rates.overnight@1: the business day, YYYY-MM-DD."),
  op: z.enum(RULE_OPS).describe("gt: value above threshold. gte, lt, lte, eq likewise. YES when the rule holds."),
  threshold: z.string().describe('Threshold in the template\'s unit with at most its decimals: USD for a candle ("67.16"), a fraction per hour for funding ("0.0000125"), coins for open interest ("30000"), whole tokens for stablecoin supply ("8000000000"), a fraction for the Sky savings APY ("0.0375" is 3.75%), percent for rates and CPI YoY ("2.8"), the index level for CPI-U.'),
  minSignatures: z.number().int().min(MIN_SIGNATURES_FLOOR).max(64).optional().describe(`Node signatures a resolving round needs. Default ${DEFAULT_MIN_SIGNATURES}.`),
  initialYesPct: z.number().min(1).max(99).optional().describe("Starting YES price in percent. Default 50."),
  name: z.string().optional().describe("Market name, 64 bytes at most. Default e.g. `SOL 1h close above 67.16?` or `CPI YoY, Nov 2026 above 2.8?`."),
  fallbackResolver: z.string().optional().describe("Wallet that may settle either side if no round resolves the market by fallback_after (1 day after resolvable-from, 3 days for BLS and rates templates). Default: the creating wallet."),
};

export interface CreateArgs {
  template?: (typeof TEMPLATE_IDS)[number];
  coin?: string;
  interval?: (typeof MARKET_INTERVALS)[number];
  closesAt?: number | string;
  hour?: string;
  chain?: "solana" | "ethereum";
  token?: string;
  product?: "susds" | "sdai";
  series?: keyof typeof BLS_SERIES;
  month?: string;
  meeting?: string;
  bound?: "upper" | "lower";
  tenor?: (typeof TENORS)[number];
  rate?: (typeof OVERNIGHT_RATES)[number];
  date?: string;
  op: (typeof RULE_OPS)[number];
  threshold: string;
  minSignatures?: number;
  initialYesPct?: number;
  name?: string;
  fallbackResolver?: string;
}

/** The candle's close, unix seconds, from `closesAt` (unix s or ISO); undefined for the next candle. */
export function parseClosesAt(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number") return value;
  if (/^\d+$/.test(value.trim())) return Number(value.trim());
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new MarketError("invalid_input", "closesAt: unix seconds or an ISO 8601 time");
  return ms / 1000;
}

/** A market spec from template parameters only: nothing else can reach the bound source. */
export function specFor(args: CreateArgs, creator: web3.PublicKey, collateralMint: web3.PublicKey, nowSecs: number): MarketSpec {
  const template = args.template ?? HL_CANDLE_CLOSE;
  const terms = {
    op: args.op,
    threshold: args.threshold,
    ...(args.minSignatures !== undefined ? { minSignatures: args.minSignatures } : {}),
    ...(args.initialYesPct !== undefined ? { initialPriceBps: Math.round(args.initialYesPct * 100) } : {}),
    ...(args.name !== undefined ? { name: args.name } : {}),
    fallbackResolver: args.fallbackResolver ? pubkey(args.fallbackResolver, "fallbackResolver") : creator,
    collateralMint,
  };
  try {
    if (template !== HL_CANDLE_CLOSE) {
      const { coin, hour, chain, token, product, series, month, meeting, bound, tenor, rate, date } = args;
      const raw = Object.fromEntries(
        Object.entries({ template, coin: coin?.trim().toUpperCase(), hour, chain, token, product, series, month, meeting, bound, tenor, rate, date }).filter(([, v]) => v !== undefined),
      );
      return templateMarketSpec({ ...terms, params: raw as unknown as TemplateParams }, nowSecs);
    }
    if (!args.coin || !args.interval) throw new MarketError("invalid_input", "hl.candle.close@1 needs coin and interval");
    const interval = args.interval;
    const closesAt = parseClosesAt(args.closesAt);
    let candleStartMs: number | undefined;
    if (closesAt === undefined) {
      // The next candle that closes at least MIN_LEAD_SECS from now.
      candleStartMs = nextCandleStart(interval, nowSecs * 1000);
      while ((candleStartMs + HL_INTERVAL_MS[interval]) / 1000 < nowSecs + MIN_LEAD_SECS) candleStartMs += HL_INTERVAL_MS[interval];
    }
    return templateMarketSpec(
      { ...terms, coin: args.coin, interval, ...(closesAt !== undefined ? { closesAt } : { candleStartMs: candleStartMs! }) },
      nowSecs,
    );
  } catch (error) {
    if (error instanceof MarketError) throw error;
    throw new MarketError("invalid_input", error instanceof Error ? error.message : String(error));
  }
}

/** The template and parameters a spec's source was built from (always one: specFor only builds templates). */
export function templateOf(spec: MarketSpec) {
  // A live template's source has no time in it: the hour is the binding's observe_after.
  const match = recognizeSource(spec.source.bytes, spec.observeAfter);
  if (!match) throw new Error("internal: a template spec's source is not recognised");
  const { template, ...templateParams } = match.params;
  return { template, templateParams, match };
}

const createOutput = z.object({
  ...writeOutput,
  market: z.string(),
  marketId: z.string(),
  binding: z.string(),
  sourceId: z.string(),
  name: z.string(),
  rule: z.string(),
  template: z.string(),
  templateParams: z.record(z.unknown()),
  closesAt: z.string(),
  resolvableFrom: z.string(),
  resolvableUntil: z.string().optional().describe("Live templates only: the last second a resolving round may be signed at; after it only the fallback resolver can settle."),
  fallbackAfter: z.string(),
  fallbackResolver: z.string(),
  creator: z.string(),
  liquidityUsdc: z.string(),
  createsToday: z.number().int(),
});

function registerCreateMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "create_market",
    {
      title: "Create a prediction market from a template",
      description:
        "Create a YES/NO pm-AMM market settled by Molpha, from template parameters only: a `template` (default hl.candle.close@1) with its parameters (a Hyperliquid candle or hourly funding payment, a BLS month, an FOMC meeting, a Treasury or SOFR/EFFR day) and a rule (`op`, `threshold`). The template builds the source with the data point inside it, so the market settles on that one value and cannot be left unpinned. Trading stops when the candle closes or the funding is paid, a minute before the hour for open interest, or 10 minutes before a scheduled release or statement; anyone can settle it once the value is published (resolvableFrom) with a Molpha round (resolve_market). Open interest, stablecoin supply (token.supply@1) and the Sky savings rate (sky.savingsRate@1) are live: a round counts only from resolvableFrom to resolvableUntil (2 minutes; Ethereum reads open 20 minutes after the hour and read the finalized block at the hour); after that only the fallback resolver can settle it. One v1 transaction binds the source, creates the market and optionally seeds liquidity (`liquidityUsdc`); it costs about 0.1 SOL of rent budget, mostly returned, plus the liquidity. The fallback resolver (default: the creating wallet) may settle either side if no one resolves it within a day of the close. Refuses a duplicate of an existing market (duplicate_market). Run preview_market first and confirm the spec with the person. Signed by OWNER_KEYPAIR (capped by MOLPHA_MARKET_MAX_LIQUIDITY_USDC and MOLPHA_MARKET_MAX_CREATES_PER_DAY), or returned unsigned for `owner`.",
      inputSchema: {
        ...createInputs,
        liquidityUsdc: z.string().optional().describe('Collateral to deposit as liquidity in the same transaction, e.g. "50". Default none.'),
        allowDuplicate: z.boolean().optional().describe("Create even if a market with the same data point and rule exists (duplicate_market otherwise). Default false: trade the existing one instead."),
        owner: ownerInput,
        dryRun: dryRunInput,
      },
      outputSchema: createOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    toolHandler(createOutput, async (args: CreateArgs & { liquidityUsdc?: string; allowDuplicate?: boolean; owner?: string; dryRun?: boolean }) => {
      await checkDeployment(ctx);
      const s = signingFor(ctx, args.owner);
      const dryRun = dryRunOf(ctx, args.dryRun);
      const nowSecs = ctx.now();
      const spec = specFor(args, s.wallet, ctx.config.collateralMint, nowSecs);
      if (!args.allowDuplicate) {
        const dupes = await duplicatesOf(ctx, spec);
        if (dupes.length > 0) {
          throw new MarketError(
            "duplicate_market",
            `A market on the same data point and rule exists (${dupes[0]!.market}): trade it instead of splitting liquidity, or pass allowDuplicate: true.`,
            { duplicates: dupes },
          );
        }
      }
      const decimals = await mintDecimals(ctx.connection, ctx.config.collateralMint);
      const liquidity = args.liquidityUsdc ? toAtomic(args.liquidityUsdc, decimals, "liquidityUsdc") : 0n;
      if (s.mode === "local") {
        checkAmountCap(asUsdcAtomic(liquidity, decimals), ctx.config.maxLiquidityAtomic, "liquidity", "MOLPHA_MARKET_MAX_LIQUIDITY_USDC");
        checkCreateCap(ctx, false);
      }
      const { blockhash, lastValidBlockHeight } = await ctx.connection.getLatestBlockhash("confirmed");
      const tx = await buildCreateMarket(ctx.connection, ctx.config.resolverProgram, s.wallet, spec, { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, liquidity);
      const t = templateOf(spec);
      const summary = {
        market: tx.market,
        marketId: tx.marketId,
        binding: tx.binding,
        sourceId: tx.sourceId,
        name: tx.name,
        rule: `value ${RULE_SYMBOL[args.op]} ${args.threshold.trim()}`,
        template: t.template,
        templateParams: t.templateParams,
        closesAt: iso(tx.endTs),
        resolvableFrom: iso(tx.observeAfter),
        ...(spec.observeBefore ? { resolvableUntil: iso(spec.observeBefore) } : {}),
        fallbackAfter: iso(tx.fallbackAfter),
        fallbackResolver: tx.fallbackResolver,
        creator: s.wallet.toBase58(),
        liquidityUsdc: fromAtomic(liquidity, decimals),
      };
      const done = await finish(ctx, s, dryRun, "create_market", tx, summary, () => checkCreateCap(ctx, true));
      return { ...done, ...summary, createsToday: createsToday() };
    }),
  );
}


/** Bound markets on the same data point (source, and observe_after: every live market on one coin shares a source) with the same rule: a new one would split liquidity. */
async function duplicatesOf(ctx: Context, spec: MarketSpec) {
  const sourceId = Buffer.from(spec.source.id).toString("hex");
  const threshold = formatInt256Decimal(spec.threshold, templateOf(spec).match.decimals);
  const all = await ctx.listMarkets(ctx.connection, ctx.config.resolverProgram, ctx.now());
  return all
    .filter((m) => m.sourceId.replace(/^0x/, "") === sourceId && m.observeAfter === spec.observeAfter && m.ruleOp === spec.ruleOp && m.threshold === threshold)
    .map((m) => ({ market: m.market, name: m.name, status: m.status, yesPrice: m.yesPrice, pinned: m.pinned }));
}

const previewOutput = z.object({
  name: z.string(),
  rule: z.string(),
  template: z.string(),
  templateParams: z.record(z.unknown()),
  sourceId: z.string(),
  source: z.record(z.unknown()).describe("The source document the market binds: what a resolving round fetches."),
  closesAt: z.string(),
  resolvableFrom: z.string(),
  resolvableUntil: z.string().optional().describe("Live templates only: the last second a resolving round may be signed at; after it only the fallback resolver can settle."),
  fallbackAfter: z.string(),
  fallbackResolver: z.string().nullable().describe("Default: the creating wallet (null when none is known yet)."),
  minSignatures: z.number().int(),
  currentValue: z
    .object({
      ok: z.boolean(),
      dataPoint: z.string().nullable().describe("The latest published data point of the same series, e.g. the last closed candle or last released month; null when none is known."),
      candleClosedAt: z.string().optional(),
      display: z.string().optional(),
      reason: z.string().optional(),
    })
    .describe("The series' latest published value, read through the gateway for free (the market's own data point is not out yet)."),
  duplicates: z.array(z.object({ market: z.string(), name: z.string(), status: z.string(), yesPrice: z.number(), pinned: z.boolean() })),
  cost: z.object({
    wallet: z.string().nullable(),
    solLamports: z.string().nullable().describe("What the create transaction takes from the wallet, simulated (fee and rent; liquidity is collateral, below)."),
    solNote: z.string().optional(),
    liquidityUsdc: z.string(),
    resolveRoundUsdc: z.string().nullable().describe("One x402 round at the market's quorum, paid at resolve time by whoever resolves."),
  }),
});

function registerPreviewMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "preview_market",
    {
      title: "Preview a market before creating it",
      description:
        "Compile template parameters (the same as create_market) into the exact market spec and check it, without signing or paying: name, rule, the bound source and its times; the current value of that series (the latest closed candle, settled hour, released month or published day, through the gateway's free preview) so the person can judge the threshold; existing markets on the same data point and rule (create_market refuses those); and the cost: SOL the create transaction takes (simulated for `owner` or this server's signer), the liquidity, and the round price at resolve time. Show this to the person and get their confirmation before create_market. Read only.",
      inputSchema: {
        ...createInputs,
        liquidityUsdc: z.string().optional().describe('Liquidity to include in the cost, e.g. "50". Default none.'),
        owner: z.string().optional().describe("Wallet to simulate the cost for. Default: this server's signer."),
      },
      outputSchema: previewOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    toolHandler(previewOutput, async (args: CreateArgs & { liquidityUsdc?: string; owner?: string }) => {
      await checkDeployment(ctx);
      const wallet = args.owner ? pubkey(args.owner, "owner") : (ctx.signer?.publicKey ?? null);
      const nowSecs = ctx.now();
      // No wallet yet: compile with a placeholder creator (the fallback defaults to it), reported as null.
      const spec = specFor(args, wallet ?? ctx.config.resolverProgram, ctx.config.collateralMint, nowSecs);
      const decimals = await mintDecimals(ctx.connection, ctx.config.collateralMint);
      const liquidity = args.liquidityUsdc ? toAtomic(args.liquidityUsdc, decimals, "liquidityUsdc") : 0n;
      const t = templateOf(spec);

      const latest = latestPublished(t.match.params, nowSecs);
      let currentValue: { ok: boolean; dataPoint: string | null; candleClosedAt?: string; display?: string; reason?: string };
      if (!latest) {
        currentValue = { ok: false, dataPoint: null, reason: "no earlier data point of this series is in the calendars" };
      } else {
        const pv = await previewSource(ctx.config.gatewayUrl, buildSource(latest).bytes);
        currentValue = {
          dataPoint: describeParams(latest),
          ...(latest.template === HL_CANDLE_CLOSE ? { candleClosedAt: iso((latest.candleStartMs + HL_INTERVAL_MS[latest.interval]) / 1000) } : {}),
          ...(pv.ok ? { ok: true, display: pv.display } : { ok: false, reason: pv.reason }),
        };
      }

      const [duplicates, round] = await Promise.all([
        duplicatesOf(ctx, spec),
        planX402Round(x402Context(ctx), spec.source, spec.minSignatures).then(
          (p) => fromAtomic(p.priceAtomic, 6),
          () => null,
        ),
      ]);

      let solLamports: string | null = null;
      let solNote: string | undefined;
      if (!wallet) {
        solNote = "Pass `owner` (or run with OWNER_KEYPAIR) to simulate the SOL cost.";
      } else {
        const { blockhash, lastValidBlockHeight } = await ctx.connection.getLatestBlockhash("confirmed");
        const tx = await buildCreateMarket(ctx.connection, ctx.config.resolverProgram, wallet, spec, { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) }, liquidity);
        const [before, sim] = await Promise.all([ctx.connection.getBalance(wallet, "confirmed"), simulateWire(ctx.connection, tx.unsignedWire, false, [wallet.toBase58()])]);
        if (sim.ok && sim.lamportsAfter) solLamports = String(before - sim.lamportsAfter[0]!);
        else solNote = `The create transaction does not simulate for this wallet: ${JSON.stringify(sim.error ?? null)} ${sim.logs.slice(-2).join(" | ")}`.trim();
      }

      return {
        name: spec.name,
        rule: `value ${RULE_SYMBOL[args.op]} ${args.threshold.trim()}`,
        template: t.template,
        templateParams: t.templateParams,
        sourceId: `0x${Buffer.from(spec.source.id).toString("hex")}`,
        source: JSON.parse(new TextDecoder().decode(spec.source.bytes)) as Record<string, unknown>,
        closesAt: iso(spec.endTs),
        resolvableFrom: iso(spec.observeAfter ?? spec.endTs + MIN_SETTLE_SECS),
        ...(spec.observeBefore ? { resolvableUntil: iso(spec.observeBefore) } : {}),
        fallbackAfter: iso(spec.fallbackAfter ?? (spec.observeAfter ?? spec.endTs + MIN_SETTLE_SECS) + MIN_FALLBACK_DELAY_SECS),
        fallbackResolver: wallet || args.fallbackResolver ? spec.fallbackResolver.toBase58() : null,
        minSignatures: spec.minSignatures,
        currentValue,
        duplicates,
        cost: { wallet: wallet?.toBase58() ?? null, solLamports, ...(solNote ? { solNote } : {}), liquidityUsdc: fromAtomic(liquidity, decimals), resolveRoundUsdc: round },
      };
    }),
  );
}

const tradeOutput = z.object({
  ...writeOutput,
  market: z.string(),
  side: z.enum(["yes", "no"]),
  tradeMode: z.enum(["buy", "sell"]),
  amountIn: z.string(),
  expectedOut: z.string(),
  minOutput: z.string().describe("The swap fails below this."),
  quoteMethod: z.enum(["simulation", "estimate"]),
  yesPriceBefore: z.number(),
  position: positionSchema().optional().describe("Local mode, live: the wallet's balances after the trade."),
});

function registerTradeMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "trade_market",
    {
      title: "Trade a prediction market",
      description:
        "Buy or sell YES/NO shares of a pinned market: quotes the swap, sets the minimum output from `maxSlippageBps` (default 100 = 1%), and builds one transaction that also opens any token accounts the trade needs. Refuses a market whose source is not pinned to a data point (unpinned_market). Signed by OWNER_KEYPAIR (capped by MOLPHA_MARKET_MAX_TRADE_USDC), or returned unsigned for `owner`.",
      inputSchema: {
        ...tradeInputs,
        maxSlippageBps: z.number().int().min(0).max(5000).optional().describe("Allowed shortfall from the quote, basis points. Default 100."),
        owner: ownerInput,
        dryRun: dryRunInput,
      },
      outputSchema: tradeOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    toolHandler(tradeOutput, async (args: TradeArgs & { maxSlippageBps?: number; owner?: string; dryRun?: boolean }) => {
      await checkDeployment(ctx);
      const s = signingFor(ctx, args.owner);
      const dryRun = dryRunOf(ctx, args.dryRun);
      const m = await loadMarket(ctx, args.market);
      requirePinned(m);
      const { amountIn, decimals, outDecimals, q } = await quoteFor(ctx, m, args, s.wallet);
      if (s.mode === "local") {
        // The cap is in USDC: a market on another collateral would be counted at its token amount.
        if (!m.account.collateralMint.equals(ctx.config.collateralMint)) {
          throw new MarketError(
            "collateral_mismatch",
            `This market's collateral is ${m.account.collateralMint.toBase58()}, not this server's ${ctx.config.collateralMint.toBase58()} (MOLPHA_MARKETS_COLLATERAL_MINT), so MOLPHA_MARKET_MAX_TRADE_USDC cannot bound it. Trade it from another wallet with \`owner\`.`,
          );
        }
        const collateral = args.mode === "buy" ? asUsdcAtomic(amountIn, decimals) : asUsdcAtomic(q.expectedOut, outDecimals);
        checkAmountCap(collateral, ctx.config.maxTradeAtomic, "trade", "MOLPHA_MARKET_MAX_TRADE_USDC");
      }
      const minOutput = (q.expectedOut * BigInt(10_000 - (args.maxSlippageBps ?? 100))) / 10_000n;
      const tx = await buildTrade(ctx.connection, m.account, { owner: s.wallet, market: m.binding.market, side: args.side, mode: args.mode, amountIn, minOutput }, ctx.now());
      const summary = {
        market: m.summary.market,
        side: args.side,
        tradeMode: args.mode,
        amountIn: fromAtomic(amountIn, decimals),
        expectedOut: fromAtomic(q.expectedOut, outDecimals),
        minOutput: fromAtomic(minOutput, outDecimals),
        quoteMethod: q.method,
        yesPriceBefore: m.summary.yesPrice,
      };
      const done = await finish(ctx, s, dryRun, "trade_market", tx, summary);
      return { ...done, ...summary, ...(done.signature ? { position: await displayPosition(ctx, s.wallet, m) } : {}) };
    }),
  );
}

const resolveOutput = z.object({
  ...writeOutput,
  transaction: transactionSummary().optional(),
  market: z.string(),
  rule: z.string(),
  signaturesRequired: z.number().int(),
  preview: z.object({ display: z.string(), encoded: z.string() }).optional().describe("The gateway's free, unsigned read of the source now."),
  expectedSide: z.enum(["yes", "no"]).optional().describe("Dry run without an attestation: the side the previewed value gives."),
  roundPriceUsdc: z.string().optional().describe("What the x402 round costs (or would cost)."),
  side: z.enum(["yes", "no"]).optional().describe("The side the signed round settles."),
  value: z.string().optional().describe("The signed value, hex."),
  valueDisplay: z.string().optional().describe("The signed value in the template's units, e.g. 62.11."),
  roundTimestampMs: z.string().optional(),
  payment: z
    .object({ amountUsdc: z.string(), payerSignature: z.string(), receipt: z.record(z.unknown()).optional(), roundId: z.string().optional() })
    .optional()
    .describe("Local mode, when this server paid for the round."),
  attestation: z.record(z.unknown()).optional().describe("The signed round the market settles on. Keep it: a failed send can be retried with it, without paying again."),
});

function registerResolveMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "resolve_market",
    {
      title: "Resolve a prediction market with a Molpha round",
      description:
        "Settle a pinned market whose data point is out (from its resolvableFrom time), with a threshold-signed Molpha round on its bound source. Either pass `attestation` (a round you already have, e.g. from @molpha/mcp's execute_x402_round run on describe_market's `source` and `signaturesRequiredToResolve`), or let this server buy one: it previews the source through the gateway for free (not inside a live market's 2-minute window, where it pays at once), pays one x402 round with OWNER_KEYPAIR (capped by MOLPHA_X402_MAX_PRICE_USDC and MOLPHA_X402_MAX_SPEND_PER_DAY_USDC), checks the round against the binding as the program will, and sends `resolve`. The program verifies the signature and decides the side itself; anyone may resolve, and the cranker gains nothing either way. Refuses an unpinned market, one already resolved, one before its resolvable-from time, and, after a live market's resolvableUntil, buying a round (window_closed): a round signed by resolvableUntil, passed as `attestation`, still settles it; otherwise only the fallback resolver can. Without OWNER_KEYPAIR, pass `owner` and an `attestation`: the resolve transaction comes back unsigned. `dryRun: true` previews and prices without paying.",
      inputSchema: {
        market: marketInput,
        attestation: z
          .unknown()
          .optional()
          .describe("A signed round on this market's source: the gateway's attestation, or the result @molpha/mcp's execute_x402_round / get_round_result returned. Omit to have this server buy one."),
        owner: ownerInput,
        dryRun: dryRunInput,
      },
      outputSchema: resolveOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    toolHandler(resolveOutput, async (args: { market: string; attestation?: unknown; owner?: string; dryRun?: boolean }) => {
      await checkDeployment(ctx);
      const s = signingFor(ctx, args.owner);
      const dryRun = dryRunOf(ctx, args.dryRun);
      const m = await loadMarket(ctx, args.market);
      requirePinned(m);
      // After a closing window only buying is refused: a round signed inside it still settles the market
      // (resolve bounds the round's timestamp, not the submission time), so a given one goes to checkRound.
      const why = notResolvable(m, ctx.now());
      const closed = windowClosed(m, ctx.now());
      if (why && !(closed && args.attestation !== undefined)) {
        throw new MarketError(closed ? "window_closed" : "market_not_resolvable", `Market ${m.summary.market} cannot be resolved: ${why}.`);
      }
      const signaturesRequired = await resolveQuorum(ctx, m);
      const base = { market: m.summary.market, rule: m.summary.rule, signaturesRequired };

      let attestation: GatewayAttestation | undefined;
      let extra: Record<string, unknown> = {};
      if (args.attestation !== undefined) {
        attestation = attestationFrom(args.attestation);
        if (!attestation) throw new MarketError("invalid_input", "attestation is not a signed Molpha round (gateway attestation, or execute_x402_round's result)");
      } else {
        // Inside a closing window there is no time for a preview before paying: the round is bought at
        // once and checked against the rule after (checkRound), as the keeper does. A dry run pays nothing.
        const preview = !m.binding.observeBefore || dryRun ? await previewBoundSource(ctx.config.gatewayUrl, m.binding) : null;
        if (preview && !preview.ok) throw new MarketError("market_not_resolvable", `Not paying for a round: ${preview.reason}.`);
        if (preview?.ok) extra = { preview: { display: preview.display, encoded: preview.encoded } };
        const x = x402Context(ctx);
        const plan = await planX402Round(x, boundSource(m.binding), signaturesRequired);
        extra.roundPriceUsdc = fromAtomic(plan.priceAtomic, 6);
        if (dryRun && preview?.ok) {
          const value = Uint8Array.from(Buffer.from(preview.encoded.slice(2), "hex"));
          const expectedSide = evaluateRule(m.binding.valueKind, m.binding.ruleOp, value, m.binding.ruleThreshold) ? "yes" : "no";
          return { mode: s.mode, dryRun: true, ...base, ...extra, expectedSide };
        }
        if (s.mode === "unsigned") {
          throw new MarketError(
            "attestation_required",
            "This server pays for rounds only with its own OWNER_KEYPAIR. Buy the round with @molpha/mcp's execute_x402_round on `source` with `signaturesRequired`, then call resolve_market again with its result as `attestation`.",
            { source: JSON.parse(plan.source.canonical) as unknown, signaturesRequired, roundPriceUsdc: extra.roundPriceUsdc },
          );
        }
        checkRoundSpend(ctx, plan.priceAtomic);
        const q = await quoteX402Round(x, plan, s.wallet);
        const paid = await payX402Round(x, q, s.wallet, await keypairMessageSigner(s.signer.secretKey), ctx.config.maxRoundPriceAtomic);
        if (paid.charged) recordRoundSpend(paid.amountAtomic);
        const payment = {
          amountUsdc: paid.charged ? fromAtomic(paid.amountAtomic, 6) : "0",
          payerSignature: paid.payerSignature,
          ...(paid.receipt ? { receipt: paid.receipt } : {}),
          ...(paid.roundId ? { roundId: paid.roundId } : {}),
        };
        if (!paid.attestation) {
          throw new MarketError("round_failed", `The x402 round answered HTTP ${paid.http.status}${paid.error ? `: ${paid.error}` : ""}${paid.charged ? " (the payment was spent)" : " (nothing was charged)"}.`, { payment });
        }
        attestation = paid.attestation;
        extra.payment = payment;
      }

      const signed = attestation;
      try {
        const side = checkRound(m, signed, ctx.now());
        const decimals = checkBinding(m.binding).match?.decimals;
        const valueDisplay = decimals === undefined ? undefined : formatInt256Decimal(hexToBytes(signed.payload.value), decimals);
        const roundFields = { side, value: signed.payload.value, ...(valueDisplay ? { valueDisplay } : {}), roundTimestampMs: String(signed.payload.timestamp), attestation: signed };
        const tx = await buildResolve(ctx.connection, ctx.config.resolverProgram, s.wallet, m.binding.market, signed, { molphaProgram: ctx.config.molphaProgram });
        const done = await finish(ctx, s, dryRun, "resolve_market", tx, { ...base, side });
        return { ...done, ...base, ...extra, ...roundFields };
      } catch (error) {
        // A round this server paid for is never lost: retry with `attestation` instead of paying again.
        if (!extra.payment || (error instanceof MarketError && error.code === "round_not_usable")) throw error;
        const code = error instanceof Error && typeof (error as { code?: unknown }).code === "string" ? (error as unknown as { code: string }).code : "resolve_failed";
        throw new MarketError(code, `${error instanceof Error ? error.message : String(error)} The paid round is in details.attestation: call resolve_market again with it instead of paying again.`, {
          attestation: signed,
          payment: extra.payment,
        });
      }
    }),
  );
}

const redeemOutput = z.object({
  ...writeOutput,
  market: z.string(),
  action: z.enum(["claim_winnings", "redeem_pairs"]),
  amount: z.string().describe("Shares redeemed: winning shares, or YES+NO pairs, decimal."),
  position: positionSchema().optional(),
});

function registerRedeemMarket(server: McpServer, ctx: Context): void {
  server.registerTool(
    "redeem_market",
    {
      title: "Redeem prediction-market shares",
      description:
        "Turn a wallet's shares of a pinned market back into collateral: after resolution, claim the winning side 1:1; before it, burn matched YES+NO pairs. Refuses when there is nothing to redeem (nothing_to_redeem) or the market is unpinned. Signed by OWNER_KEYPAIR, or returned unsigned for `owner`.",
      inputSchema: { market: marketInput, owner: ownerInput, dryRun: dryRunInput },
      outputSchema: redeemOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    toolHandler(redeemOutput, async (args: { market: string; owner?: string; dryRun?: boolean }) => {
      await checkDeployment(ctx);
      const s = signingFor(ctx, args.owner);
      const dryRun = dryRunOf(ctx, args.dryRun);
      const m = await loadMarket(ctx, args.market);
      requirePinned(m);
      const p = await readPosition(ctx.connection, s.wallet, m.account);
      // Throws `nothing_to_redeem` when the wallet holds no winning shares (or no pairs before resolution).
      const tx = await buildRedeem(ctx.connection, m.account, s.wallet, m.binding.market, { yes: BigInt(p.yes), no: BigInt(p.no) });
      const shares = await mintDecimals(ctx.connection, m.account.yesMint);
      const summary = { market: m.summary.market, action: tx.action, amount: fromAtomic(tx.amount, shares) };
      const done = await finish(ctx, s, dryRun, "redeem_market", tx, summary);
      return { ...done, ...summary, ...(done.signature ? { position: await displayPosition(ctx, s.wallet, m) } : {}) };
    }),
  );
}

const sendOutput = z.object({
  action: z.string().describe("The tool that prepared the transaction."),
  signature: z.string(),
  summary: z.record(z.unknown()).describe("What the preparing tool reported about it."),
});

function registerSendMarketTransaction(server: McpServer, ctx: Context): void {
  server.registerTool(
    "send_market_transaction",
    {
      title: "Send a signed market transaction",
      description:
        "Send a transaction a write tool on this server returned unsigned (create_market, trade_market, resolve_market or redeem_market with `owner`), after the wallet signed it. Only transactions this server prepared in the last 90 seconds are accepted, byte for byte; every signature must verify. Waits for confirmation.",
      inputSchema: { transaction: z.string().describe("The signed transaction, base64 wire bytes.") },
      outputSchema: sendOutput,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    toolHandler(sendOutput, async (args: { transaction: string }) => {
      let wire: Uint8Array;
      try {
        wire = fromBase64(args.transaction.trim());
      } catch {
        throw new MarketError("invalid_transaction", "transaction must be base64 wire bytes");
      }
      const { action, summary } = await takePrepared(wire);
      const signature = await sendAndConfirm(ctx.connection, wire, action);
      return { action, signature, summary };
    }),
  );
}

export const TOOL_NAMES = [
  "list_market_templates",
  "list_markets",
  "preview_market",
  "describe_market",
  "quote_market_trade",
  "create_market",
  "trade_market",
  "resolve_market",
  "redeem_market",
  "send_market_transaction",
] as const;

export function registerTools(server: McpServer, ctx: Context): void {
  registerListMarketTemplates(server, ctx);
  registerListMarkets(server, ctx);
  registerPreviewMarket(server, ctx);
  registerDescribeMarket(server, ctx);
  registerQuoteMarketTrade(server, ctx);
  registerCreateMarket(server, ctx);
  registerTradeMarket(server, ctx);
  registerResolveMarket(server, ctx);
  registerRedeemMarket(server, ctx);
  registerSendMarketTransaction(server, ctx);
}
