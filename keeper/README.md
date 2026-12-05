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

Nothing here depends on the template. Each template sets `observe_after` to when its value is
published (a minute after a candle's close; 08:35 ET on a BLS release day; the morning after the
NY Fed publishes a new target range, SOFR or EFFR; the afternoon after H.15 carries a yield), so the
keeper waits for it. A preview that fails because the value is not out yet, or because the Fed's
H.15 download fails a date's first request, costs nothing and is retried on the next pass.

## Market creation helper

Market building lives in `@molpha/pm-markets` (`../sdk`), which the keeper links (`link:../sdk`,
resolved from source with `--conditions=source`, so nothing needs building first). `pnpm
create-market` uses its `createMarketV1Message`, `hlCandleClose` and `bindingFieldsFromSource`.
Install `../sdk` once before the keeper: `pnpm -C ../sdk install`.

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
pnpm -C ../sdk install && pnpm install
KEYPAIR_PATH=~/keys/cranker.json pnpm keeper --once --dry-run        # read and preview; simulate only with a cached attestation; never pays or sends
KEYPAIR_PATH=~/keys/cranker.json CONFIRM_SPEND=1 pnpm keeper          # loop every POLL_SECS (30)
```

Other env: `SOLANA_RPC_URL` (devnet), `GATEWAY_URL` (`https://gateway.molpha.io`),
`RESOLVER_PROGRAM_ID` (overrides the package's resolver IDL), `KEEPER_STATE`
(`.keeper-state.json`), `CU_LIMIT`, `CU_PRICE_MICROLAMPORTS`. Flags: `--once`, `--dry-run`,
`--market=<pubkey>`.

## Adversarial demo

`pnpm adversarial --market=<pubkey>` shows the program, not the keeper, refusing genuine Molpha
rounds that do not fit an unresolved market. It sends `resolve` with two attestations:

| Case | Round | Expected error | Cost |
| --- | --- | --- | --- |
| Wrong source | The HL SOL 1m fixture (`fixtures/hl_sol_1m_rounds.json`), a real registry v5 round of another source | `WrongSource` | Free |
| Below `min_signatures` | A round on the market's own source, bought at `min_signatures - 1` | `BelowMinSignatures` | One x402 round |

Devnet sells no round below `ProtocolConfig.min_signers` (3), so the second case needs a market
created with `--min-signatures 4` or more (devnet registry v5 has 5 nodes). Both errors come before
the time and signature checks in `resolve`, so neither waits for `observe_after`. The below-min round
itself needs the market's candle to have closed (the source refuses an open candle): `--pay` previews
the source for free first and pays nothing if the preview fails.

- With no flags, both are simulated only.
- `--send` lands each failing transaction with preflight skipped and prints its explorer link with
  the error read back from the on-chain logs. It costs the transaction fees only.
- `--pay` buys the below-min round. It also needs `CONFIRM_SPEND=1` and a price within
  `MAX_ROUND_USDC`.

The command never sends a transaction that simulates clean. It then checks that the market is still
unresolved, and exits non-zero if a case got the wrong error.

```bash
KEYPAIR_PATH=~/keys/cranker.json CONFIRM_SPEND=1 pnpm adversarial --market=<pubkey> --send --pay
```

## IDLs and versions

`@molpha/pm-markets` vendors the IDLs in `sdk/src/idl/`: the resolver's (from `anchor build`; a
keeper test compares it with `target/idl` when present), pm-AMM `d5b407b`, and Molpha release `MoLFzbM…` (molpha-solana-program `27bbbe6`).
`@molpha/sdk` is pinned to the `0.3.0` release. It builds the same source bytes and ids as the
`0.3.0-dev-20261119103714` build used for S3 (the golden fixtures are unchanged).

## Tests

`pnpm test` (offline): Binding offsets and decoding, the coalition key against a real submitter's,
the signed rule compare, `preflight` against all three live HL rounds and each rejection, the
preimage read-back, the state file, and that `fixtures/keeper_resolve_ix.json` is current. The Rust
suite runs that instruction against the real program.
