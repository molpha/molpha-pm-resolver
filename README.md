# Molpha Resolver for pm-AMM

An Anchor program that owns pm-AMM markets through a per-market PDA (`["auth", market]` is
`market.authority`) and resolves each one only on a valid Molpha attestation of the source bound
at creation. Design: `../Claude outputs/Molpha Resolver for pm-AMM — Design Doc v0.md` (v1
corrections in the implementation plan).

- Program ID (local keypair, not deployed): `A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4`
- Molpha: verifier `molpha-verifier =0.4.0` from crates.io (its Registry owner check is baked to
  `MoLFzbM…`, the public devnet program). Never a path/git dependency.
- pm-AMM: CPI through `declare_program!(pm_amm)` over `idls/pm_amm.json` (sparkfun-labs/pm-amm `d5b407b`).

## Instructions

| Instruction | Signer | Does |
| --- | --- | --- |
| `init_binding` | creator | Binds a future pm-AMM `market_id` to `source_id`, its whole preimage (≤ 2 KiB, `keccak256 == source_id`), rule, `min_signatures` (≥ 2), `observe_after`, `observe_before` (0, or 30 s to 1 h after `observe_after`), a required fallback key with `fallback_after ≥ observe_after + 1 day`, `void_values` |
| `begin_binding` | creator | `init_binding` for wallets without v1: same checks, the account sized for `preimage_len`, only the first chunk stored; status `Writing` (2) |
| `append_preimage` | creator | Next chunk of a `Writing` binding; the last one checks `keccak256 == source_id` and makes it `Ready` |
| `close_binding` | creator | Returns the rent of a binding whose market was never created (status `Ready` or `Writing`) |
| `create_market` | creator | Funds the auth PDA, CPIs `initialize_market` with it signing, sweeps it to 0, creates its fee ATA |
| `resolve` | anyone | Registry canonical + live at the clock, source, quorum floor (node signers only), `observe_after ≤ ts ≤ now+60s` (`ObservedTooEarly`), `ts ≤ observe_before` when it is set (`ObservedTooLate`), not a void value, signature, rule → CPI `resolve_market` |
| `fallback_resolve` | fallback key | Only after `fallback_after`, only while unresolved |
| `claim_creator_fees` | anyone | Auth PDA's fee balance → creator's token account |
| `migrate_binding` | anyone (pays the extra rent) | Moves a `Ready`/`Live` binding written before `observe_before` existed to the current layout with `observe_before = 0`; refuses anything else (`NotLegacyBinding`), so it runs once per account |

## Trust assumptions the program cannot check

- **Pin the source to a time.** Without a closing window (`observe_before = 0`) `resolve` accepts
  any valid round from `observe_after` until the market is resolved. A source that reads a moving
  value (a current price) then lets a cranker request rounds until one lands on the side it wants.
  There are two kinds of template:
  - *Dated* templates (candle close, funding, CPI, FOMC, Treasury, overnight rates) read a fixed,
    closed data point named in the source, in exact mode, and have no window.
  - *Live* templates (`hl.openInterest@1`, `token.supply@1`, `sky.savingsRate@1`) read the value at
    round time. The source has no time in it (every market on one coin, token or product shares a
    source id); the binding's window does the pinning: `observe_after` on the hour, `observe_before`
    2 minutes later, trading closing a minute before the hour. Ethereum reads (Ethereum supply, the
    Sky savings rate) are pinned by the nodes to the finalized block 20 minutes before the round's
    timestamp, so their window opens 20 minutes after the hour and reads the state at the hour. A round outside the window fails `ObservedTooLate`, and since
    the gateway stamps every round "now", a window nobody used leaves only `fallback_resolve`.
    Inside the window rounds can differ; a cranker who buys several can pick one, which matters only
    when the value sits within a hair of the threshold (the tolerance median and the short window
    narrow this; it is not removed). Stablecoin supply can also be lowered after trading closes by
    anyone holding the token: every SPL mint, and USDS and USDe on Ethereum, let holders burn their
    own tokens (only the issuers change Ethereum USDC and USDT). With the supply just above the
    threshold, whoever wins below it can burn the difference, at the cost of what they burn. Accepted
    and documented, not prevented: Solana keeps no past state to read from before the close.

  `@molpha/pm-markets` builds markets from templates only, and its `checkBinding` reports
  `pinned: false` for any market whose stored source is not byte-identical to a template, whose
  trading outlasts the data point, or whose window is not the template's; agent tools refuse those.
- **`void_values` and `value_kind` are the creator's.** The program cannot parse the preimage, so
  it trusts that every fallback word is listed and that the kind matches `output.type`. The keeper
  warns when they do not (`bindingWarnings`); the app should derive both from the source.
- **The fallback key is trusted.** Every binding has one (required on-chain, since pm-AMM standalone
  markets have no void and a dead source would otherwise lock funds). After `fallback_after` it can
  resolve either side while the market is unresolved. The oracle path stays open throughout, so a
  keeper that resolves before `fallback_after` always settles from data.
- **Squatting (split creation only).** Created in one v1 transaction (below), the binding and the
  market land together, so there is nothing to squat. The legacy fallback (`begin_binding`, then
  `append_preimage` + `create_market`) and any client that sends `init_binding` and `create_market`
  separately make the market id public in between: anyone can create that pm-AMM market first,
  `create_market` then fails, and `close_binding` returns the rent. Use random ids.

## Creating a market: one v1 transaction

v1 transactions (SIMD-0385, up to 4096 bytes and 64 accounts) are active on devnet and mainnet
(feature `txv1aq4p…`). `init_binding` with the whole preimage plus `create_market` measure 1763
bytes for the 854-byte Hyperliquid source and 3085 bytes at the program's limits (2048-byte
preimage, 4 void values), 171k CU. `@molpha/pm-markets` (`sdk/src/market.ts`) builds it with `@solana/kit`
(`createMarketV1Message`) and derives `value_kind` and `void_values` from the source.

- In v1 an **unset compute-unit or loaded-data limit means 0**: set both in the message config
  (`CREATE_CU_LIMIT` 400k, loaded data 64 MiB). There are no ComputeBudget instructions.
- Send a v1 transaction over 1232 bytes with `encoding: "base64"`.
- A source up to about 600 bytes still fits a legacy `init_binding` (613 bytes measured 1070); the
  854-byte Hyperliquid candle builds to about 1271 bytes, over the 1232 legacy limit.
- Only Backpack had announced v1 signing (checked 2026-12-03); Phantom and Solflare had not, and
  Ledger rejects v1 even through Phantom. The app reads the wallet's Wallet Standard
  `solana:signTransaction` feature and uses the v1 path when `supportedTransactionVersions`
  includes `1` (`@solana/wallet-standard-features` ≥ 1.5.0).

## Creating a market without v1 (legacy fallback, 2026-12-05)

Wallets without v1 create the same market in legacy transactions, signed in one prompt
(`signAllTransactions`) and sent in order, each confirmed before the next:

1. `begin_binding` with the first 700 preimage bytes: 1119 bytes.
2. Middle `append_preimage` chunks of up to 900 bytes (none for the HL candle).
3. The last chunk + `create_market` (+ the liquidity deposit when it fits): 953 bytes, 1044 with a
   100 mUSDC deposit.

The binding is allocated for the whole preimage in step 1 and becomes `Ready` only when the last
byte lands and its keccak matches; `create_market` refuses a `Writing` binding. Not atomic: see
Squatting above. The app builds it in `createMarketLegacyTransactions`
(`app/src/lib/resolver/market.ts`); `fixtures/app_create_legacy.json` is run by the Rust suite.
Trading, liquidity and the keeper's `resolve` (609 bytes) are legacy-sized in any case.

## Deploying

See [docs/deploy-devnet.md](docs/deploy-devnet.md). In short:
- `scripts/deploy/preflight.sh` checks everything read-only;
- `scripts/deploy/deploy.sh --yes` deploys and `scripts/deploy/verify.sh` checks the on-chain bytes;
- `pnpm create-market` (in `keeper/`) creates a Hyperliquid candle market in one v1 transaction.

## Build and test

```bash
scripts/fetch-fixtures.sh   # devnet pm-AMM + Metaplex binaries (sha256-pinned)
anchor build --arch v3      # rebuild before tests: LiteSVM loads target/deploy/molpha_resolver.so
                            # v3: devnet refuses v0-v2 deploys (SIMD-0500); deploying needs solana-cli 4.x
cargo test --workspace
cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings
```

The suite runs against the real devnet pm-AMM and Metaplex binaries, the real Molpha Registry v5
account and a real devnet attestation (see `fixtures/README.md`).

## Package: `@molpha/pm-markets`

`sdk/` (TypeScript, pnpm) is the client library the keeper and the MCP server share (the app still has its own copy):
time-pinned source templates and `checkBinding`, the one-transaction v1 create, market reads
(price, position, settling event), trade and redeem transactions, and the `resolve` instruction.
See `sdk/README.md`.

```bash
cd sdk && pnpm install && pnpm test
```

## Keeper

`keeper/` (TypeScript, pnpm) resolves live markets permissionlessly: it lists `Binding`s, waits for
`observe_after`, reads the bound source back from the on-chain preimage, previews it for free (not
inside a closing window, where it pays at once and wakes at the window's start), pays one x402 round, and submits `resolve` after a clean simulation. See `keeper/README.md`.

## MCP server: `@molpha/resolver-mcp`

`mcp/` (TypeScript, pnpm) is an MCP server for agents: list templates and markets, create a market
from template parameters, trade, resolve with a Molpha round and redeem, with no human operator. It
is separate from `@molpha/mcp`, which covers the Molpha protocol itself (rounds, attestations,
sources); `resolve_market` can buy its own round or take one an agent got from `@molpha/mcp`. See
`mcp/README.md`.

```bash
pnpm -C sdk install && cd keeper && pnpm install && pnpm test
```
