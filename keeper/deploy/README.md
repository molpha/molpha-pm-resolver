# Deploying the keeper to a droplet

The keeper service (`pnpm serve`, see `../README.md`) does two jobs on one DigitalOcean droplet:

- it resolves every resolver market that is due;
- it keeps open markets listed (`SEED=1`).

[`keeper-deploy.yml`](../../.github/workflows/keeper-deploy.yml) deploys it.

```
push to main (keeper/**, sdk/**) ─► keeper-deploy.yml
    test    keeper typecheck + tests
    image   keeper/Dockerfile → ghcr.io/molpha/pm-resolver-keeper:{main, sha-<short>}
    deploy  GitHub Environment `devnet`:
              writes .env from the environment's variables and secrets
              uploads compose.yml, deploy.sh, .env to DEPLOY_PATH over SSH
              deploy.sh: pull (with the job's token over stdin), up -d, wait for healthy
```

On the droplet (`/opt/pm-resolver-keeper`):

| Path | What | Written by |
| --- | --- | --- |
| `compose.yml`, `deploy.sh`, `.env` | the service definition and its settings | every deploy (change settings in GitHub, not here) |
| `keys/operator.json` | the operator key | you, once (below); never in GitHub |
| `data/keeper-state.json` | paid rounds and spend, kept across restarts | the keeper |

No port is open to the internet. The health endpoint listens on `127.0.0.1:8080` only.

## One-time setup

Run these steps from the repository root on your machine. Replace `<droplet>` with the droplet's IP
address. If you can, give the droplet a Reserved IP and use that.

### 1. Bootstrap the droplet

```bash
ssh-keygen -t ed25519 -N '' -C pm-resolver-keeper -f ~/keys/pm-resolver-deploy_key
ssh root@<droplet> "bash -s -- '$(cat ~/keys/pm-resolver-deploy_key.pub)'" < keeper/deploy/bootstrap.sh
```

`bootstrap.sh` (Ubuntu 22.04 or 24.04) does the following:
- installs Docker and the compose plugin;
- creates the `deploy` user that the workflow logs in as;
- creates `/opt/pm-resolver-keeper`, with `keys/` and `data/` owned by uid 1000 (the container's
  user);
- enables ufw with only SSH open.

You can run it again safely.

### 2. Create, install and fund the operator key

The operator key does three jobs: it pays for rounds (devnet USDC), signs resolves and market
creations (SOL), and provides liquidity (mUSDC, which the keeper tops up from pm-AMM's faucet). It
lives only on the droplet and in your local backup.

```bash
solana-keygen new --no-bip39-passphrase --outfile ~/keys/pm-resolver-operator.json
ssh root@<droplet> 'install -m 600 -o 1000 -g 1000 /dev/stdin /opt/pm-resolver-keeper/keys/operator.json' < ~/keys/pm-resolver-operator.json
OPERATOR=$(solana-keygen pubkey ~/keys/pm-resolver-operator.json); echo "$OPERATOR"
```

Fund it on devnet from any wallet that holds devnet SOL and devnet USDC (`PAYER`, a keypair file).
The amounts below cover about 13 seeded markets a day until Dec 15, plus markets other people create:

```bash
PAYER=/path/to/a/funded/devnet-keypair.json
solana transfer --url https://api.devnet.solana.com --keypair "$PAYER" --allow-unfunded-recipient "$OPERATOR" 5
spl-token transfer --url https://api.devnet.solana.com --owner "$PAYER" --fee-payer "$PAYER" --fund-recipient \
  4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU 12 "$OPERATOR"
```

`4zMMC9…` is devnet USDC, the mint the Molpha program prices x402 rounds in. For more, use Circle's
faucet (<https://faucet.circle.com>, Solana Devnet). For more SOL, use <https://faucet.solana.com>.

### 3. Create the `devnet` GitHub Environment

In GitHub: molpha/molpha-pm-resolver → Settings → Environments → New environment → `devnet`.

Add these:

| Kind | Name | Required | Value |
| --- | --- | --- | --- |
| variable | `DEPLOY_HOST` | yes | the droplet's IP |
| secret | `DEPLOY_SSH_KEY` | yes | the contents of `~/keys/pm-resolver-deploy_key` (the private key). Delete the local copy afterwards if you like. |
| variable | `DEPLOY_SSH_KNOWN_HOSTS` | recommended | the output of `ssh-keyscan -H <droplet>`, checked once by hand. If unset, the workflow trusts whatever key the runner sees and prints a warning. |
| variable | `FALLBACK_RESOLVER` | yes while `SEED=1` | a pubkey whose private key is **not** on the droplet, e.g. the deployer `ChqEaXBMWTAMwpdBrZ1x1wn9rWRZieyRZPjnXy97p9Rv`. It may settle a seeded market either way, but only a day after nobody resolved it. |
| secret | `SOLANA_RPC_URL` | no | a devnet RPC URL with an API key (Helius, …). The default public RPC drops requests now and then. |
| variable | `SEED_DRY_RUN` | no | `1` to simulate creates without sending them (recommended for the first deploy). Default `0`. |
| variable | `SEED` | no | `0` to resolve only. Default `1`. |
| variable | `SEED_RULES` | no | Rule IDs, or `default` for all five (`../README.md`). |
| variable | `SEED_LIQUIDITY_MUSDC`, `SEED_MIN_SOL`, `SEED_MAX_PER_DAY`, `SEED_POLL_SECS` | no | Defaults `50`, `0.3`, `20`, `60`. |
| variable | `CONFIRM_SPEND`, `MAX_SPEND_USDC`, `MAX_ROUND_USDC`, `MAX_ROUNDS_PER_MARKET`, `POLL_SECS` | no | Defaults `1`, `30`, `0.2`, `2`, `30`. `MAX_SPEND_USDC` is a running total kept in `data/`, so raise it when it runs out. |
| variable | `DEPLOY_SSH_USER`, `DEPLOY_PATH`, `GATEWAY_URL` | no | Defaults `deploy`, `/opt/pm-resolver-keeper`, `https://gateway.molpha.io`. |

To require an approval before each deploy, add yourself as a required reviewer on the environment.

### 4. First deploy

1. Set `SEED_DRY_RUN=1`.
2. Merge the PR that adds this workflow, or open Actions → **Keeper deploy** → Run workflow on
   `main`. The run builds the image, deploys it, and waits until the container reports healthy.
3. Read the logs (Operations, below). You should see each due market handled and each seed rule's
   create `simulates clean`.
4. Set `SEED_DRY_RUN=0` and run the workflow again with **build** unticked. The keeper starts
   creating markets.

The first image push creates the GHCR package `molpha/pm-resolver-keeper`, linked to this
repository. The deploy pulls it with the job's own token, so the droplet stores no registry
credential.

## Operations

Log in as the deploy user: `ssh -i ~/keys/pm-resolver-deploy_key deploy@<droplet>`.

```bash
cd /opt/pm-resolver-keeper
curl -s localhost:8080/healthz                                  # ok, failing markets, spend, outcomes, seeding
docker compose --env-file .env -f compose.yml logs -f --tail 100
docker compose --env-file .env -f compose.yml ps
```

- **Redeploy or change a setting:** edit the variable in the `devnet` environment, then Actions →
  Keeper deploy → Run workflow with **build** unticked. `.env` is rewritten on every deploy.
- **Roll back:** Run workflow with **ref** set to an earlier commit SHA and **build** unticked. That
  commit's image must already be published.
- **Pause seeding:** set `SEED=0`, or `SEED_DRY_RUN=1`, and redeploy. **Stop everything:**
  `docker compose --env-file .env -f compose.yml down` on the droplet.
- **Check funds:** `solana balance --url https://api.devnet.solana.com $OPERATOR` and
  `spl-token accounts --url https://api.devnet.solana.com --owner $OPERATOR`. Below `SEED_MIN_SOL`
  the seeder pauses, and `/healthz` shows `"lowSol": true`. Without USDC, the keeper cannot pay for
  rounds.
- **Spend cap:** when the total spend reaches `MAX_SPEND_USDC`, the keeper logs "MAX_SPEND_USDC
  reached" and stops paying. Raise the variable and redeploy. The total is kept in
  `data/keeper-state.json`, so do not delete that file.
- **Unhealthy:** `/healthz` answers 503 when resolve passes stop completing, or when a market ends
  in `error`, `round-failed` or `rejected` three passes in a row. `failing` names the markets; the
  logs say why.
- **Restarts:** Docker restarts the container if it exits, including the keeper's own exit when a
  resolve pass hangs longer than 120 s or a seed pass longer than 600 s, and after a reboot.
