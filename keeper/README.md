# Resolver keeper

A permissionless cranker for the Molpha Resolver. It holds no privileged key: anyone can run it, and
a wrong attestation only fails its own transaction. It does hold a funded payer: SOL for the
`resolve` fee and USDC for each x402 round (0.10 devnet USDC at T=3 on 2026-12-02).

## What one pass does

For each `Binding` with status `Live` (`getProgramAccounts`, memcmp on the discriminator and the
status byte at offset 203):

1. Skip if the pm-AMM market is resolved, its authority is not our auth PDA, or the clock (block
   time) is before `observe_after`.
2. Reuse the cached paid attestation if it still passes the checks; an attestation stays valid, so a
   failed send never costs a second round.
3. Otherwise read the source back from the on-chain preimage (the keeper cannot request a round by
   source ID alone) and check its keccak equals `source_id`. Log a warning when the binding does not
   match it (the program cannot check these): `value_kind` against `output.type`, fallback words
   missing from `void_values`, a tolerance-mode source. Then preview it on
   `POST /v1/source/preview` (free). A preview that errors, is inconclusive or returns a fallback
   word stops here without paying.
4. Pay one x402 round at `T = max(min_signatures, protocol min_signers)`. The 402 quote is checked
   against the program's ProtocolConfig (price, treasury, USDC mint, request memo) before signing.
   The attestation is written to the state file before anything else happens.
5. Run the `resolve` checks locally in the program's order (source, quorum floor counted over node
   signers only, `observe_after`, future drift, void values) and predict the side.
6. Compute the coalition key from the Registry snapshot the round names, simulate
   `resolve` with a compute limit (250k by default; measured ~73k), and send only if the simulation
   is clean.

## Market creation helper

`src/market.ts` is for clients that create markets (the app, scripts), not for the keeper loop:

- `createMarketV1Message(program, creator, spec, blockhash)`: `init_binding` (whole preimage) +
  `create_market` as one unsigned v1 message, with the compute and loaded-data limits set (in v1
  an unset limit means 0). Sign with the wallet, send base64-encoded.
- `bindingFieldsFromSource(src)`: `value_kind` from `output.type`, `void_values` from the source's
  fallback words. Never ask the creator for these.
- `legacyCreatePlan(...)`: the same as separate legacy transactions, for wallets without v1.

## Spending limits

Paying needs `CONFIRM_SPEND=1`; without it the keeper previews and logs what it would pay.
`--dry-run` never pays, even with `CONFIRM_SPEND=1`: it stops before the x402 payment and only
simulates `resolve` for a market that already has a paid attestation in the state file.

| Env | Default | Meaning |
| --- | --- | --- |
| `MAX_ROUND_USDC` | 0.2 | Refuse a round priced above this |
| `MAX_ROUNDS_PER_MARKET` | 2 | Paid rounds per market before giving up on it |
| `MAX_SPEND_USDC` | 1 | Total USDC recorded in this state file |

Only a 400, 402 or 409 answer comes before settlement; any other answer counts as spent.

## Run

```bash
pnpm install
KEYPAIR_PATH=~/keys/cranker.json pnpm keeper --once --dry-run        # read and preview; simulate only with a cached attestation; never pays or sends
KEYPAIR_PATH=~/keys/cranker.json CONFIRM_SPEND=1 pnpm keeper          # loop every POLL_SECS (30)
```

Other env: `SOLANA_RPC_URL` (devnet), `GATEWAY_URL` (`https://gateway.molpha.io`),
`RESOLVER_PROGRAM_ID` (overrides `idl/molpha_resolver.json`), `KEEPER_STATE`
(`.keeper-state.json`), `CU_LIMIT`, `CU_PRICE_MICROLAMPORTS`. Flags: `--once`, `--dry-run`,
`--market=<pubkey>`.

## IDLs and versions

`idl/` vendors the resolver IDL (from `anchor build`; a test compares it with `target/idl` when
present), pm-AMM `d5b407b`, and Molpha release `MoLFzbM…` (molpha-solana-program `27bbbe6`).
`@molpha/sdk` is pinned to `0.3.0-dev-20261119103714`, the build molpha-scenarios used for S3;
move to `0.3.0` once the npm release-age gate allows it (after 2026-12-03 20:29 UTC).

## Tests

`pnpm test` (offline): Binding offsets and decoding, the coalition key against a real submitter's,
the signed rule compare, `preflight` against all three live HL rounds and each rejection, the
preimage read-back, the state file, and that `fixtures/keeper_resolve_ix.json` is current. The Rust
suite runs that instruction against the real program.
