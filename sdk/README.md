# @molpha/pm-markets

Client library for pm-AMM markets settled by the Molpha resolver: build them from time-pinned
templates, read them, trade them, and resolve them. Used by the keeper and the resolver MCP server
(`../mcp`, `@molpha/resolver-mcp`); the web app still has its own copy.

## Why templates

The resolver program cannot parse a source. It checks `keccak(preimage) == source_id` at creation
and accepts any valid round from `observe_after` on. A source that reads a live value would let a
cranker pay for rounds until one lands on the side it wants. So:

- `templateMarketSpec` takes template parameters only (coin, interval, candle, rule, threshold):
  there is no way to pass a source, and the time window ends up inside the source id.
- `checkBinding` (and `pinned` on every `MarketSummary`) rebuilds the source from the parameters it
  reads out of the stored preimage and compares bytes. A market is `pinned` only when the source is
  a template byte for byte, trading stops by the time the data point is fixed, and the value kind
  and void values are the template's.

Templates: `hl.candle.close@1`, the close of one Hyperliquid perp candle (int256, 4 decimals). New
markets take 1h, 4h or 1d candles closing 10 minutes to 30 days ahead.

## API

| Module | Exports |
| --- | --- |
| templates | `hlCandleClose`, `recognizeSource`, `checkBinding`, `TEMPLATES` |
| spec | `templateMarketSpec`, `nextCandleStart`, `lastClosedCandleStart`, `candleStartOf`, rule labels |
| market | `buildCreateMarket` (one unsigned v1 transaction), `createMarketV1Message`, `marketAccounts` |
| read | `listMarkets`, `readMarket`, `readPosition`, `readResolution`, `parseResolution`, `yesPrice` |
| trade | `quoteTrade`, `buildTrade`, `buildRedeem` (unsigned v0 transactions) |
| attestation, resolve | `preflight`, `attestationFrom`, `coalitionKeyFor`, `resolveInstruction`, `buildResolve` |
| source | `boundSource`, `bindingWarnings`, `previewSource` / `previewBoundSource` (the gateway's free dry run) |
| x402 | `planX402Round`, `quoteX402Round`, `payX402Round`, `readX402Pricing`, `keypairMessageSigner` |
| tx | `signedWire`, `decodeWire`, `allSignaturesValid`, base64 helpers |

`attestationFrom` reads a signed round in the gateway's shape or in the flat shape `@molpha/mcp`'s
`execute_x402_round` returns. The x402 client checks the gateway's 402 quote against ProtocolConfig and
the registry (price, treasury, mint, request memo) before the payer signs; the payer signs through a
callback over the message bytes, so the module never holds a key.

Transactions come back as bytes (`messageBytes`, `unsignedWire`, `signers`): a caller on another
`@solana/kit` or `@solana/web3.js` copy signs `messageBytes` (ed25519) and calls `signedWire`.
`@anchor-lang/core`, `@solana/web3.js`, `@solana/spl-token` and `@molpha/sdk` are peer dependencies.

This package creates markets in one v1 transaction (`init_binding` carries the whole preimage), so
the signer must support v1; keypairs do. The program also has a legacy path (`begin_binding` +
`append_preimage`), built only by the web app for now.

## Development

```bash
pnpm install
pnpm typecheck && pnpm test   # offline: fixtures from ../fixtures
pnpm build                    # dist/ for publishing
```

The create and resolve builders are checked byte for byte against `fixtures/keeper_create_v1.json`
and `fixtures/keeper_resolve_ix.json`, which the Rust suite runs against the real program. In this
repository the keeper links the package from source (`link:../sdk` with `--conditions=source`).
