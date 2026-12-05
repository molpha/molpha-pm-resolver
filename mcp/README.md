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

Templates (`template` in `create_market`, default `hl.candle.close@1`; definitions in
`../sdk/src/catalog/`):

| Template | Settles on | Parameters | Trading stops |
|---|---|---|---|
| `hl.candle.close@1` | One Hyperliquid perp candle's close, USD, 4 decimals | `coin`, `interval` (1h, 4h, 1d), `closesAt` | At the candle's close |
| `hl.funding@1` | One perp's funding payment at the top of a UTC hour (for the hour before), a fraction per hour, 18 decimals | `coin`, `hour` (the payment time) | At the payment |
| `hl.openInterest@1` | One perp's open interest read at the top of a UTC hour, in coins, 18 decimals (live: tolerance mode) | `coin` (SOL, BTC, ETH), `hour` (the reading time) | A minute before the hour; a round counts only until 2 minutes after it (`resolvableUntil`) |
| `token.supply@1` | One stablecoin's total supply at the top of a UTC hour, whole tokens (Solana: int256, tolerance; Ethereum: uint256 at the token's decimals, exact) | `chain` (solana: USDC, USDT, PYUSD; ethereum: USDC, USDT, USDS, USDe), `token`, `hour` | A minute before the hour; the window is 2 minutes from the hour (Solana) or from 20 minutes after it (Ethereum reads the finalized block 20 minutes back) |
| `sky.savingsRate@1` | Sky Savings Rate (sUSDS) or DAI Savings Rate (sDAI) APY at the top of a UTC hour, a fraction, uint256 18 decimals | `product` (susds, sdai), `hour` | A minute before the hour; the window opens 20 minutes after it |
| `bls.value@1` | CPI-U index level (NSA, never revised) for one month, 6 decimals | `series` (cpi), `month` | 10 min before the scheduled 08:30 ET release |
| `bls.cpiYoy@1` | CPI-U 12-month change for one month, percent, 1 decimal | `month` | 10 min before the scheduled 08:30 ET release |
| `fed.target@1` | Upper or lower bound of the fed funds target range the day after an FOMC meeting, percent, 5 decimals | `meeting`, `bound` | 10 min before the 14:00 ET statement |
| `treasury.yield@1` | H.15 Treasury par yield for one tenor and day, percent, 5 decimals | `tenor`, `date` | 14:00 ET that day |
| `rates.overnight@1` | SOFR or EFFR for one day, percent, 5 decimals | `rate`, `date` | 07:30 ET on the publication day |

Nothing in a source says when its value becomes public, so the BLS and FOMC templates carry the
official calendars (read 2026-12-05; CPI releases through November 2027, FOMC meetings
through 2027) and refuse a month or meeting outside them. `resolvableFrom` is the publication time,
and the fallback resolver waits 3 days past it for these templates (1 day for Hyperliquid). Except
CPI YoY, each source is byte-identical to the Molpha Data catalog template it names
(`fixtures/catalog_golden.json`).

Open interest, stablecoin supply and the Sky savings rate are live values, so their markets have a closing window: after `resolvableUntil`
`resolve_market` no longer buys a round (`window_closed`) and its status turns `closed`. A round
signed by `resolvableUntil` and passed as `attestation` still settles it (the program bounds the
round's timestamp, not the submission time); without one, only the fallback resolver can settle it,
a day later. Inside the 2-minute window `resolve_market` pays for the round at once
instead of previewing first. Duplicates are matched on source, hour (`observe_after`) and rule.

Stablecoin supply can move after trading closes without the issuer: any holder can burn their own
tokens on Solana (every mint) and on Ethereum for USDS and USDe; only the issuers change Ethereum USDC
and USDT. With the supply just above the threshold, whoever wins below it can burn the difference and
cross it, at the cost of the tokens burned. This is accepted and documented, not prevented (Solana
keeps no past state to read from before the close).

## Tools

| Tool | Writes | What it does |
|---|---|---|
| `list_market_templates` | no | Templates, limits, deployment, this server's signer, caps and dry-run lock |
| `list_markets` | no | Bound markets with status, YES price, rule, close and resolvable-from times, `pinned` |
| `describe_market` | no | One market: rule, source document, quorum to resolve, prices, resolution, a wallet's position |
| `preview_market` | no | The same parameters as `create_market`, compiled and checked: the exact spec, the series' latest published value (free gateway preview), existing markets on the same data point and rule, and the cost (simulated SOL, liquidity, round price at resolve time) |
| `quote_market_trade` | no | Expected output and fee for a buy or sell |
| `create_market` | yes | Template parameters (`template` and its parameters, `op`, `threshold`) plus optional `liquidityUsdc`; one v1 transaction binds the source, creates the market and seeds liquidity. Refuses a duplicate (`duplicate_market`) unless `allowDuplicate` |
| `trade_market` | yes | Buy or sell YES/NO with a slippage bound (`maxSlippageBps`, default 100) |
| `resolve_market` | yes | Settle with a Molpha round: pass `attestation`, or let the server preview the source for free, pay one x402 round and send `resolve` |
| `redeem_market` | yes | Claim the winning side after resolution, or burn YES+NO pairs before it |
| `send_market_transaction` | yes | Send a transaction a write tool returned unsigned, after the wallet signed it |

An agent creating a market for a person: `preview_market`, show the spec, value and cost, ask
anything ambiguous (which candle or month, which time zone, which unit), then `create_market` once they confirm. The model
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
