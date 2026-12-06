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

## Running it as a service (`pnpm serve`)

`src/serve.ts` runs the same resolve pass in a loop for a server, plus two things a laptop run lacks:

- **It survives hangs.** Every RPC and gateway request has a deadline (`FETCH_TIMEOUT_MS`, 20 s).
  A resolve pass still running after `TICK_TIMEOUT_SECS` (120 s) exits the process, for the supervisor
  to restart it. A 2-minute closing window cannot be lost to one stuck request.
- **It reports health.** `GET /healthz` on `PORT` (8080) answers 503 when no resolve pass has
  completed for three poll intervals plus the pass deadline, or when three passes in a row had a
  market end in `error`, `round-failed` or `rejected` (listed under `failing`). Otherwise 200. The
  body shows the cranker, the USDC spent, each unresolved market's last outcome and the seeding state.

With `SEED=1`, it also keeps open markets listed (`src/seeder.ts`). Each rule names a series. For each
one, the next data point gets a market unless one with that source and window already exists, from
any creator. The chain is the state, so a restart creates nothing twice. The threshold is the
series' latest value as the gateway previews it (the last closed candle, the current supply),
rounded to the rule's step, so a market opens near even odds.

| Rule (`SEED_RULES`) | Market | Cadence |
| --- | --- | --- |
| `sol-1h` | SOL 1h candle close | every 3 hours |
| `btc-4h` | BTC 4h candle close | every 4 hours |
| `eth-1d` | ETH daily candle close | daily |
| `usdc-supply-solana` | USDC supply on Solana at 18:00 UTC | daily |
| `btc-oi` | BTC open interest on Hyperliquid at 16:00 UTC | daily |

All five come to about 13 markets a day. Each costs about 0.031 SOL (measured; the binding and
pm-AMM's accounts keep their rent) and deposits `SEED_LIQUIDITY_MUSDC` (50) mUSDC. When the key runs
short of mUSDC, the seeder asks pm-AMM's devnet faucet, at most once an hour. Settling costs one
round each, about 0.1 devnet USDC. Seeding pauses below `SEED_MIN_SOL` (0.3) and stops after
`SEED_MAX_PER_DAY` (20). `SEED_DRY_RUN=1` builds and simulates each create and sends nothing.

Seeding runs in its own loop, every `SEED_POLL_SECS` (60), so a slow create never delays a resolve.
A seed pass still running after `SEED_TIMEOUT_SECS` (600) restarts the process once the current
resolve pass ends. Seeding errors show in `/healthz` under `seeding` but do not turn it red.

`FALLBACK_RESOLVER` is required with `SEED=1`. Use a key that is not on the server: it may settle a
seeded market either way, but only a day after nobody resolved it from data.

### Deploy

[`deploy/README.md`](deploy/README.md) covers the droplet setup, the GitHub Environment and
operations. The `Keeper deploy` workflow tests the keeper, builds `keeper/Dockerfile` (from the
repository root, because the keeper links `../sdk`) and deploys over SSH on every push to `main` that
touches `keeper/` or `sdk/`.

To run the image locally:

```bash
docker build -f keeper/Dockerfile -t pm-resolver-keeper .     # from the repository root
docker run --rm -p 127.0.0.1:8080:8080 -v "$PWD/.keeper-data:/data" -v ~/keys/operator.json:/keys/operator.json:ro \
  -e KEYPAIR_PATH=/keys/operator.json -e SEED=1 -e SEED_DRY_RUN=1 -e FALLBACK_RESOLVER=<pubkey> pm-resolver-keeper
```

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
