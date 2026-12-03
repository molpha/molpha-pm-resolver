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
| `init_binding` | creator | Binds a future pm-AMM `market_id` to `source_id`, preimage (≤ 2 KiB, chunked), rule, `min_signatures` (≥ 2), `observe_after`, a required fallback key with `fallback_after ≥ observe_after + 1 day`, `void_values` |
| `append_preimage` | creator | Next preimage chunk; the last one checks `keccak256(preimage) == source_id` |
| `close_binding` | creator | Returns the rent of a binding whose market was never created (status `Writing` or `Ready`) |
| `create_market` | creator | Funds the auth PDA, CPIs `initialize_market` with it signing, sweeps it to 0, creates its fee ATA |
| `resolve` | anyone | Registry canonical + live at the clock, source, quorum floor (node signers only), `observe_after ≤ ts ≤ now+60s`, not a void value, signature, rule → CPI `resolve_market` |
| `fallback_resolve` | fallback key | Only after `fallback_after`, only while unresolved |
| `claim_creator_fees` | anyone | Auth PDA's fee balance → creator's token account |

## Trust assumptions the program cannot check

- **Pin the source to a time.** `resolve` accepts any valid round from `observe_after` until the
  market is resolved. A source that reads a moving value (a current price) lets a cranker request
  rounds until one lands on the side it wants. Bind sources that read a fixed, closed data point
  (the Hyperliquid candle source) in exact mode.
- **`void_values` and `value_kind` are the creator's.** The program cannot parse the preimage, so
  it trusts that every fallback word is listed and that the kind matches `output.type`. The keeper
  warns when they do not (`bindingWarnings`); the app should derive both from the source.
- **The fallback key is trusted.** Every binding has one (required on-chain, since pm-AMM standalone
  markets have no void and a dead source would otherwise lock funds). After `fallback_after` it can
  resolve either side while the market is unresolved. The oracle path stays open throughout, so a
  keeper that resolves before `fallback_after` always settles from data.
- **Squatting.** The market id is public after `init_binding`; anyone can create that pm-AMM market
  first. `create_market` then fails and `close_binding` returns the rent. Send `init_binding` and
  `create_market` in one transaction when the preimage fits, and use random ids.

## Build and test

```bash
scripts/fetch-fixtures.sh   # devnet pm-AMM + Metaplex binaries (sha256-pinned)
anchor build                # rebuild before tests: LiteSVM loads target/deploy/molpha_resolver.so
cargo test --workspace
cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings
```

The suite runs against the real devnet pm-AMM and Metaplex binaries, the real Molpha Registry v5
account and a real devnet attestation (see `fixtures/README.md`).

## Keeper

`keeper/` (TypeScript, pnpm) resolves live markets permissionlessly: it lists `Binding`s, waits for
`observe_after`, reads the bound source back from the on-chain preimage, previews it for free, pays
one x402 round, and submits `resolve` after a clean simulation. See `keeper/README.md`.

```bash
cd keeper && pnpm install && pnpm test
```
