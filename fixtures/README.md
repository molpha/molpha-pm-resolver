# Test fixtures

| File | What | Source |
| --- | --- | --- |
| `pm_amm.so`, `mpl_token_metadata.so` | Program binaries (gitignored) | `scripts/fetch-fixtures.sh` (devnet dump, sha256-pinned) |
| `molpha_registry_v5.json` | Molpha Registry v5 account, PDA `["molpha_registry", 5u32le]` = `6GBpaDM1…QRC`, owner `MoLFzbM…` | `solana account … --output json-compact`, devnet, 2026-12-02 |
| `ecb_eurusd_submit_ix.bin` | `submit_attestation` instruction data of devnet tx `4d367mj3…tXFR4` (2026-11-30 acceptance run): discriminator, attestation (161 B), `raw_value: None`, coalition key (64 B) | `getTransaction` |
| `ecb_eurusd_source.json` | Canonical bytes of that round's source (`ecbRate("USD")` in molpha-scenarios); `keccak256` = `0x33730d17…6c12` | `@molpha/sdk` `defineSource(...).canonical` |

The attestation: value 1.0894 (int256, 4 decimals), registry v5, 3 signers of 5, unix ms timestamp on the 100 ms grid.

## `hl_sol_1m_rounds.json` (S3, 2026-12-02)

Three x402 rounds on `gateway.molpha.io` (program `MoLFzbM…`, registry v5, T=3) of one closed
Hyperliquid SOL 1m candle (start 12:06:00 UTC), source built by `scripts/hl-candle-rounds.mts`:
`POST api.hyperliquid.xyz/info {"type":"candleSnapshot",…}`, exact mode, int256 4 decimals,
asserts `n == 1`, coin, interval, and `$ts >= candle close` (nodes refuse to sign a still-open
candle). Canonical source 854 B, id `0x38e50247…8f3c`.

All three rounds signed 72.597 (`0x0b13d2`) with different signer sets (bitmaps `0x1c`, `0x19`,
`0x15`). Payer `3PWMsg…`, payment txs `pDUEYY…`, `3kMrtH…`, `2D1Yqm…` (0.10 devnet USDC each).

Hyperliquid keeps ~5000 candles per interval: a 1m candle stops being served after ~3.5 days
(then the source fails closed: `index 0 out of range`); 1h candles were still served 60 days back.

## `keeper_resolve_ix.json`

The `resolve` instruction the TS keeper builds (`keeper/src/golden.ts`, `pnpm golden`) for HL round 0
on market id 1000, with the coalition key it computes from the Registry v5 fixture and a placeholder
cranker in slot 0. The Rust test `keeper_built_resolve_instruction_resolves` checks it equals the
Rust-built instruction byte for byte and resolves the market; the keeper's `pnpm test` checks the
file is current.

## `keeper_create_v1.json`

`init_binding` (whole 854-byte HL preimage) + `create_market` for market id 41 as the TS client
builds them (`keeper/src/market.ts`, `pnpm golden`), with placeholder creator and collateral mint
addresses, and the v1 wire size `@solana/kit` computed (1763). The Rust test
`keeper_built_v1_create_matches_and_runs` checks both instructions equal the Rust builders byte for
byte, that `solana-message` computes the same v1 size, and that the transaction creates the market.

## `catalog_golden.json`

Canonical sources from the Molpha Data catalog (molpha-data `af109f4`, `catalog.Builder.Build`
with no chain access) for the templates the resolver shares with it: `perp.hyperliquid.funding`
(settled hour), `macro.bls` (`access=keyless`), `rates.fomcTarget`, `treasury.parYield` and
`rates.reference`, `perp.hyperliquid.openInterest` (BTC, ETH, SOL; same commit), `token.supply`
(Solana USDC, USDT, PYUSD; Ethereum USDC, USDT, USDS, USDe) and `savings.sky` (Ethereum susds and
sdai, field apy), both also at `af109f4`, built with a resolver that answered each token's decimals
(checked on mainnet 2026-12-05: 6, except USDS and USDe at 18). Each case gives the catalog parameters, the resolver template parameters that
must build the same bytes, the canonical JSON and the source id. `sdk/src/catalog.test.ts` and the
app's catalog test build every case and compare. To regenerate, build each case with the catalog's
`Registry.Get` + `Builder.Build` and write `Source.Canonical` and `Source.ID`.

Every case was previewed on `gateway.molpha.io` on 2026-12-05 and read a value. The H.15 CSV
(`treasury.parYield`) failed with "csv has no header row" on the first request for a new date and
read fine on every request after it.

The live sources (open interest, supply, Sky) have no time in them, so their cases carry an `hour`
that only the binding uses (`observe_after`, plus 20 minutes for Ethereum reads): the tests pass
that to `recognizeSource`. The three open-interest cases were not previewed on a gateway; the nine
supply and Sky cases were, on `gateway.molpha.io` 2026-12-05, and each read a value.
