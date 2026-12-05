# @molpha/resolver-mcp

An MCP server for prediction markets settled by Molpha. Agents create pm-AMM YES/NO markets on
Solana from time-pinned templates, trade them, resolve them with a threshold-signed Molpha round and
redeem, with no human operator.

It is separate from [`@molpha/mcp`](https://github.com/molpha/mcp), which covers the Molpha protocol
itself (sources, rounds, attestations, verification). The two compose: `resolve_market` can buy its
own round, or take one an agent bought with `@molpha/mcp`'s `execute_x402_round`.

Devnet only for now: the server refuses to run its tools against another cluster unless both
`MOLPHA_MARKETS_RESOLVER_PROGRAM` and `MOLPHA_MARKETS_COLLATERAL_MINT` are set.

## Why templates

The resolver program checks that a round signs the bound source and lands after `observe_after`; it
cannot see whether the source names one point in time. A market on a live price ("SOL now") could be
re-rolled: a cranker requests rounds until one lands on the side it wants. So this server only
creates markets from templates whose time window is inside the source document, and so inside the
source ID, and it refuses to trade, resolve or redeem a market whose stored source does not re-derive
byte for byte from a known template (`unpinned_market`).

The one template today, `hl.candle.close@1`, settles on the close of one Hyperliquid perp candle
(1h, 4h or 1d) named by its start time.

## Tools

| Tool | Writes | What it does |
|---|---|---|
| `list_market_templates` | no | Templates, limits, deployment, this server's signer, caps and dry-run lock |
| `list_markets` | no | Bound markets with status, YES price, rule, close and resolvable-from times, `pinned` |
| `describe_market` | no | One market: rule, source document, quorum to resolve, prices, resolution, a wallet's position |
| `preview_market` | no | The same parameters as `create_market`, compiled and checked: the exact spec, the series' latest closed value (free gateway preview), existing markets on the same candle and rule, and the cost (simulated SOL, liquidity, round price at resolve time) |
| `quote_market_trade` | no | Expected output and fee for a buy or sell |
| `create_market` | yes | Template parameters (`coin`, `interval`, `closesAt`, `op`, `threshold`) plus optional `liquidityUsdc`; one v1 transaction binds the source, creates the market and seeds liquidity. Refuses a duplicate (`duplicate_market`) unless `allowDuplicate` |
| `trade_market` | yes | Buy or sell YES/NO with a slippage bound (`maxSlippageBps`, default 100) |
| `resolve_market` | yes | Settle with a Molpha round: pass `attestation`, or let the server preview the source for free, pay one x402 round and send `resolve` |
| `redeem_market` | yes | Claim the winning side after resolution, or burn YES+NO pairs before it |
| `send_market_transaction` | yes | Send a transaction a write tool returned unsigned, after the wallet signed it |

An agent creating a market for a person: `preview_market`, show the spec, value and cost, ask
anything ambiguous (which candle, which time zone), then `create_market` once they confirm. The model
only fills template parameters; the source, the rule and the times are compiled by code.

Every write tool takes `dryRun: true`: it builds and simulates, and signs, sends and pays nothing.
Errors come back as `{ code, message, details? }`.

## Signing modes

- **Local:** with `OWNER_KEYPAIR` set, write tools sign with that key and send. Caps apply, so a local
  trade refuses a market whose collateral is not `MOLPHA_MARKETS_COLLATERAL_MINT` (`collateral_mismatch`).
- **Unsigned:** pass `owner` (any other wallet), or run without `OWNER_KEYPAIR`. The tool simulates
  and returns `unsigned.transaction` (base64 wire bytes), its `signers` and `expiresAt`. Sign it with
  that wallet and pass it to `send_market_transaction` within 90 seconds. The server only sends
  transactions it prepared itself, held in memory: the message must be unchanged and every signature
  must verify. Caps do not apply: the outside wallet decides.

`resolve_market` in unsigned mode needs an `attestation` (the server will not pay for a round it
cannot sign for): it answers `attestation_required` with the source and quorum to request.

## Resolving with `@molpha/mcp`

1. `describe_market` returns `source` and `signaturesRequiredToResolve`.
2. Run `@molpha/mcp`'s `execute_x402_round` with that source and quorum.
3. Pass its result as `attestation` to `resolve_market`. Both the gateway's attestation and the flat
   result `@molpha/mcp` returns are accepted.

The server checks the round against the binding as the program will (source, quorum, time, void
values) before it sends anything. A round on the wrong source fails with `round_not_usable`.

## Configuration

Names match `@molpha/mcp` where they mean the same thing, so one environment configures both.

| Variable | Default | Meaning |
|---|---|---|
| `SOLANA_RPC` | `https://api.devnet.solana.com` | Solana RPC. Never printed |
| `GATEWAY_ENDPOINTS` | Molpha's default gateway | Comma-separated; the first is used for preview and x402 |
| `OWNER_KEYPAIR` (or `AGENT_KEYPAIR`) | none | Keypair file path or inline JSON array; enables local mode |
| `MOLPHA_DRY_RUN` | off | Any value but `0/false/no/off` makes every write a dry run |
| `MOLPHA_PROGRAM_ID` | the package's | Molpha program (x402 pricing, registry) |
| `MOLPHA_MARKETS_RESOLVER_PROGRAM` | devnet `A18xXEJ…` | Resolver program |
| `MOLPHA_MARKETS_COLLATERAL_MINT` | devnet mock USDC | Collateral for new markets |
| `MOLPHA_MARKET_MAX_TRADE_USDC` | 25 | Per trade, local mode |
| `MOLPHA_MARKET_MAX_LIQUIDITY_USDC` | 100 | Per create, local mode |
| `MOLPHA_MARKET_MAX_CREATES_PER_DAY` | 5 | Local mode; each create locks about 0.1 SOL of rent budget |
| `MOLPHA_X402_MAX_PRICE_USDC` | 1 | Per round the server buys |
| `MOLPHA_X402_MAX_SPEND_PER_DAY_USDC` | 10 | Rounds the server buys per UTC day |

Daily counters live in memory and reset when the server restarts.

## Run it

From this directory (Node ≥ 22.14, pnpm 12). The package links `../sdk` (`@molpha/pm-markets`),
which needs its own install:

```bash
pnpm --dir ../sdk install && pnpm install
```

```bash
pnpm start
```

`pnpm start` runs the TypeScript sources. For the built server, run `pnpm --dir ../sdk run build &&
pnpm run build`, then `node dist/index.js`.

With Claude Code, as a stdio server (use a disposable devnet key):

```bash
claude mcp add molpha-resolver --env OWNER_KEYPAIR=/path/to/devnet-agent.json -- node /abs/path/molpha-pm-resolver/mcp/dist/index.js
```

Leave out `OWNER_KEYPAIR` for a server that only reads and returns unsigned transactions.

## Develop

```bash
pnpm run typecheck
```

```bash
pnpm test
```

Tests run offline: an in-memory MCP client against a fake devnet connection, the registry fixture in
`../fixtures` and a stubbed gateway.
