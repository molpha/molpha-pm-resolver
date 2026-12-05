# Deploying the resolver to devnet

This guide takes the resolver from a local build to a market created on devnet and resolved by
the keeper. Every step that spends anything asks for an explicit flag (`--yes`, `--send`,
`CONFIRM_SPEND=1`); without it the scripts only check, plan or simulate.

## What is where

| What | Address |
| --- | --- |
| Resolver program (this repo) | `A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4` |
| pm-AMM | `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` |
| Metaplex Token Metadata | `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` |
| Molpha (release) | `MoLFzbM2hpKDGRmsbvB4vLdrNLHyZU8TkXQ1izbbtmB`, registry v5 `6GBpaDM1dPtgmJMLUhvKrzRRhbbpXpbEV7jv8CANJQRC` |
| Collateral: pm-AMM devnet mUSDC (6 decimals) | `3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ` |
| pm-AMM protocol DAO / its mUSDC account | `4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph` / `8b3zL2mXyVC33xuobCRcDhSGxzFHm61HJvZWDEyYm7Dp` |
| Molpha gateway | `https://gateway.molpha.io` |

The preflight script checks that pm-AMM and Metaplex on devnet are byte-identical to the binaries
the test suite ran against (sha256 pinned in `scripts/fetch-fixtures.sh`).

## Costs (measured 2026-12-03)

| Step | Cost |
| --- | --- |
| First deploy | **1.745 SOL needed**: 0.847 SOL stays as program-data rent (328,888-byte sBPF v3 binary), 0.847 SOL upload buffer is refunded, ~0.05 SOL fees |
| Upgrade | About the same needed while uploading; the buffer is refunded. Program data auto-extends if the binary grows |
| Create a market (1h HL candle) | ~0.05 SOL: binding rent ~0.008 (1,068 bytes) + pm-AMM accounts ~0.041; `rent_budget` 0.1 SOL is lent and swept back |
| Seed liquidity | Any amount of mUSDC; pm-AMM's deposit costs ~426k CU |
| Resolve | One x402 round, 0.10 devnet USDC at T=3 (Molpha's ProtocolConfig mint, not mUSDC), plus a ~5,000-lamport fee |

## Keys

| Key | Where | Role |
| --- | --- | --- |
| Program keypair | `target/deploy/molpha_resolver-keypair.json` (gitignored) | The program address. **Back it up now**: today the only copy is on the build machine. Losing it before the first deploy means a new program ID (and a new `declare_id!`). After the deploy it is no longer needed for upgrades |
| Deployer | Outside the repository (`DEPLOYER_KEYPAIR`) | Pays the deploy and becomes the upgrade authority. The scripts refuse a path inside the repo |
| Creator | `KEYPAIR_PATH` for `pnpm create-market` | Pays market creation; needs SOL, and mUSDC to seed liquidity |
| Keeper payer | `KEYPAIR_PATH` for `pnpm keeper` | Pays resolve fees in SOL and rounds in devnet USDC |
| Fallback resolver | Any key you control | Required on every market; can resolve either side after `fallback_after` |

Never print, paste or commit a keypair. Grep staged changes for keys before every commit.

## Steps

### 0. Build and test from `main`

```bash
git switch main && git pull --ff-only
scripts/fetch-fixtures.sh          # devnet pm-AMM + Metaplex binaries, sha256-checked
anchor build --arch v3             # target/deploy/molpha_resolver.so + target/idl
cargo test --workspace --locked
(cd keeper && pnpm install --frozen-lockfile && pnpm test)
```

### sBPF version and CLI (checked 2026-12-04)

- **Build v3** (`--arch v3`, also Anchor 1.2.1's default). Devnet runs Agave 4.5 with SIMD-0500
  (`B8JJXCy5…`) active since slot 528,768,000: the loader refuses to deploy or upgrade v0, v1 and v2.
  Mainnet has v3 active (`5cC3foj7…`) and SIMD-0500 not yet.
- **Deploy with solana-cli 4.x.** solana-cli 3.1.10 cannot deploy v3: it checks the retired v3 gate
  `BUwGLeF3…` ("Detected sbpf_version required by the executable which are not enabled"), and with
  `--skip-feature-verify` it fails to parse the ELF. Building with the pinned 3.1.10 is fine (Anchor
  uses platform-tools v1.57). Keep 3.1.10 active and point the deploy scripts at a 4.x CLI:

  ```bash
  agave-install init 4.1.1 && agave-install init 3.1.10   # installs 4.1.1, keeps 3.1.10 active
  export SOLANA_BIN_DIR=~/.local/share/solana/install/releases/4.1.1/solana-release/bin
  ```
- The LiteSVM suite runs on the Agave 4.3 runtime (sBPF VM 0.23), the same v3 as devnet. A v3
  binary was also deployed and invoked on an Agave 4.1.1 validator with devnet's feature set; a v2
  binary was refused there (`invalid account data`).

### 1. Preflight (read-only)

```bash
DEPLOYER_KEYPAIR=~/keys/resolver-deployer.json scripts/deploy/preflight.sh --with-tests
```

It checks:
- the toolchain (solana-cli ≥ 4.0 for the deploy, anchor 1.2.1) and that the RPC is devnet;
- that the program ID agrees in the keypair, `declare_id!`, `Anchor.toml`, `target/idl` and `sdk/src/idl`;
- that the `.so` is newer than every source, is the pinned sBPF version (v3), and that version is
  enabled on the cluster; that the keeper IDL is current;
- that the devnet dependencies (pm-AMM, Metaplex, Molpha registry, mUSDC) are present and unchanged;
- whether this is a first deploy or an upgrade, and the deployer's balance.

Fund the deployer first (`solana airdrop 2 <DEPLOYER> -u devnet`, or faucet.solana.com).

### 2. Deploy

```bash
DEPLOYER_KEYPAIR=~/keys/resolver-deployer.json scripts/deploy/deploy.sh         # preflight + plan
DEPLOYER_KEYPAIR=~/keys/resolver-deployer.json scripts/deploy/deploy.sh --yes   # deploy
```

The deploy runs `solana program deploy` with the program keypair, the deployer as fee payer and
upgrade authority, and a priority fee (`CU_PRICE`, default 10,000 micro-lamports/CU). Then it
verifies the result.

If it is interrupted, the upload buffer keeps its SOL:
- `solana program show --buffers -u devnet --keypair "$DEPLOYER_KEYPAIR"` lists it;
- re-running the `solana program deploy` command from `deploy.sh` with `--buffer <ADDRESS>` resumes;
- `solana program close <BUFFER> -u devnet --keypair "$DEPLOYER_KEYPAIR"` refunds it.

### 3. Verify

```bash
DEPLOYER_KEYPAIR=~/keys/resolver-deployer.json scripts/deploy/verify.sh
```

It dumps the deployed program and requires the bytes to equal `target/deploy/molpha_resolver.so`
(any padding must be zero). It also checks that the upgrade authority is the deployer. Record the
sha256 it prints, and tag the commit: `git tag deploy/devnet/<date> && git push --tags`.

### 4. Optional: publish the IDL

Explorers and generic clients read the IDL from chain. This costs rent for the IDL account.

```bash
anchor idl init -f target/idl/molpha_resolver.json A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4 \
  --provider.cluster devnet --provider.wallet ~/keys/resolver-deployer.json
```

After an upgrade that changes the interface, use `anchor idl upgrade` with the same flags.

### 5. Smoke test: create a market

`pnpm create-market` sends one v1 transaction, so it needs a v1-capable signer; a keypair file
works. In the browser app, Backpack uses the same v1 transaction and other wallets the legacy
fallback (`begin_binding` + `append_preimage`). Get mUSDC from the pm-AMM devnet faucet (via the pm-AMM app;
`POST https://pm-amm-devnet.vercel.app/api/faucet` per the builder kit, not tested here).

```bash
cd keeper
# Simulate (free): builds, signs and simulates; prints the market, source and size.
KEYPAIR_PATH=~/keys/creator.json pnpm create-market \
  --coin SOL --interval 1h --candle-start 2026-12-05T14:00:00Z \
  --op gt --threshold 140.25 --fallback <YOUR_FALLBACK_PUBKEY> --liquidity 100
# Send:
KEYPAIR_PATH=~/keys/creator.json pnpm create-market ... --send
```

Choosing the inputs:
- **Candle:** pick one that closes at least 10 minutes from now. The market closes at the candle's
  close, and the keeper may resolve 60 s after.
- **Interval:** use `1h` or longer; Hyperliquid serves 1m candles for only about 3.5 days.
- **Liquidity:** `--liquidity` seeds the pool in the same transaction. Without it, swaps fail until
  someone deposits.

Before deploy, the simulation ends in `ProgramAccountNotFound`; that already shows the RPC accepts
the v1 transaction.

### 6. Resolve with the keeper

```bash
cd keeper
KEYPAIR_PATH=~/keys/keeper.json pnpm keeper --once --dry-run          # find, preview, no spend
KEYPAIR_PATH=~/keys/keeper.json CONFIRM_SPEND=1 pnpm keeper           # loop: pays one round per market
```

Once `observe_after` passes, the keeper:
1. previews the source (free);
2. pays one round (0.10 devnet USDC);
3. simulates and sends `resolve`.

Check the result in the `Resolved` event of the transaction it prints, or by reading the pm-AMM
market (`resolved`, `winning_side`: 1 = Yes, 2 = No).

## Upgrades

1. Rebuild (`anchor build --arch v3`), test, run preflight; it reports an UPGRADE when the program exists.
2. `scripts/deploy/deploy.sh --yes`: same program ID, and program data auto-extends.
3. `scripts/deploy/verify.sh`.

**Account layout.** `Binding` has no version field. Offsets 72 (`source_id`) and 203 (`status`) are
pinned by tests and the keeper's filter; a change that moves them breaks every existing binding.
A change after them needs a migration instruction, as `observe_before` had:

### Migrating bindings to `observe_before` (2026-12)

`observe_before` (the closing window) sits after `auth_bump`, so bindings written before it are 8
bytes short and no longer deserialize: `resolve`, `fallback_resolve` and `claim_creator_fees` fail
on them with `AccountDidNotDeserialize` until they are migrated. The app and the keeper still read
them (as no window) in the meantime; the keeper skips them and logs `run pnpm migrate`.

1. Upgrade as above (steps 1-3), then copy the new IDL to `sdk/src/idl/` and
   `app/src/lib/resolver/idl/` (preflight checks both) and run `anchor idl upgrade`.
2. From `keeper/`, with the same env as the keeper (`SOLANA_RPC_URL`, `KEYPAIR_PATH`,
   `RESOLVER_PROGRAM_ID`): `pnpm migrate` lists the old-layout bindings and simulates
   `migrate_binding` on each; `pnpm migrate --yes` sends them. The payer covers 8 bytes of rent per
   binding (about 0.00006 SOL). `migrate_binding` is permissionless and refuses an account that is
   not exactly an old `Ready`/`Live` binding (`NotLegacyBinding`), so running it twice is harmless.
3. Run `pnpm migrate` again: it should list none. Open a few old market pages in the app.
4. Restart the keeper.

**Rollback.** Redeploy the `.so` from the previous tag. Keep the binary and its sha256 per tag.

## Teardown

`solana program close A18x… --bypass-warning -u devnet --keypair <DEPLOYER>` returns the
program-data rent, but **the program ID can never be used again**, and every market it owns can no
longer resolve. Do not do this while markets are open.

## Before mainnet (not in scope for the hackathon)

- Make the upgrade authority a multisig, or finalize with `--final` once stable.
- Use a verifiable build (`anchor build --verifiable --arch v3`, needs Docker) and publish the hash.
- Re-run the review: the trust assumptions in the README apply unchanged.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| Deploy: `Detected sbpf_version required by the executable which are not enabled` | solana-cli 3.x, which knows only the retired v3 gate. Set `SOLANA_BIN_DIR` to a 4.x CLI; nothing is uploaded or spent before this error |
| Deploy: `invalid account data` from the upgradeable loader | A v0-v2 binary on a cluster with SIMD-0500 active (devnet). Rebuild with `anchor build --arch v3`; close the leftover buffer to refund it |
| `ProgramAccountNotFound` in simulation | The resolver is not deployed on that cluster, or `RESOLVER_PROGRAM_ID` points elsewhere |
| `MaxLoadedAccountsDataSizeExceeded` or a 0-CU failure | A v1 transaction without its limits: an unset compute or loaded-data limit means 0. `market.ts` sets both |
| "transaction too large" | Sent as base58; a v1 transaction over 1232 bytes must use `encoding: "base64"` |
| Wallet fails to sign v1 | The wallet lacks v1 (`supportedTransactionVersions` without `1`); the app falls back to legacy transactions |
| `EndTooSoon` | `end_ts` within 300 s of the chain clock; pick a later candle |
| preflight: pm-AMM sha256 changed | pm-AMM was upgraded on devnet. Re-run `scripts/fetch-fixtures.sh`, update the pinned hash, and re-run the suite before deploying |
| Keeper: preview fails | The candle is not closed yet, or Hyperliquid no longer serves it (1m candles expire after ~3.5 days) |
