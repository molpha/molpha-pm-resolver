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
| `init_binding` | creator | Binds a future pm-AMM `market_id` to `source_id`, preimage (≤ 2 KiB, chunked), rule, `min_signatures`, `observe_after`, optional fallback, `void_values` |
| `append_preimage` | creator | Next preimage chunk; the last one checks `keccak256(preimage) == source_id` |
| `create_market` | creator | Funds the auth PDA, CPIs `initialize_market` with it signing, sweeps it to 0, creates its fee ATA |
| `resolve` | anyone | Registry canonical + live at the clock, source, quorum floor, `observe_after ≤ ts ≤ now+60s`, signature, not a void value, rule → CPI `resolve_market` |
| `fallback_resolve` | fallback key | Only after `fallback_after`, only while unresolved |
| `claim_creator_fees` | anyone | Auth PDA's fee balance → creator's token account |

## Build and test

```bash
scripts/fetch-fixtures.sh   # devnet pm-AMM + Metaplex binaries (sha256-pinned)
anchor build                # rebuild before tests: LiteSVM loads target/deploy/molpha_resolver.so
cargo test --workspace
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
