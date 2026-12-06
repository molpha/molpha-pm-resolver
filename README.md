# Molpha Resolver for pm-AMM

**pm-AMM markets that settle themselves from signed data, not from the creator's key.**

A pm-AMM market today is resolved by hand: whoever creates it is its authority and picks the winning
side after it closes. That makes every market a bet on the creator's honesty, and the pm-AMM builder
kit says so plainly: there is no oracle. This project is that oracle.

When a market is created, it is bound to one data point: a Hyperliquid candle close, a funding
payment, a stablecoin's supply at an hour, a CPI print, an FOMC decision, a Treasury yield. Those
bindings are fixed and cannot be changed. The market's pm-AMM authority is a program PDA, not a person.
After the close, anyone can buy a Molpha round for that data point and submit it. The program checks
the threshold signature of Molpha's node committee on chain, checks the source, the time and the
rule, and only then calls pm-AMM's `resolve_market`. Neither the creator nor the person who submits
the round can choose the outcome.

- **Live app (Solana devnet):** <https://pm-amm-resolver.vercel.app>
- **Program:** [`A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4`](https://explorer.solana.com/address/A18xXEJtBoXnDHVRksVZajBo4YFLyxUqPMExntGwUsj4?cluster=devnet) (devnet)
- **pm-AMM:** the deployed devnet program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`, unchanged, called by CPI
<!-- Demo video: add the link here. -->

## How a market works

1. **Create.** One transaction stores a `Binding` and calls pm-AMM's `initialize_market` with the
   resolver's PDA (`["auth", market]`) as `market.authority`. It can also add the first liquidity.
   The binding holds:
   - the source document (its keccak is the Molpha source ID);
   - the rule (`> 67.00`, `< 45B`, …) and the minimum number of node signatures;
   - the time window in which a round counts;
   - a fallback key.
2. **Trade.** The market is an ordinary pm-AMM market until `end_ts`. Trading, liquidity and
   redemption use pm-AMM's own instructions and the app's pm-AMM screens.
3. **Resolve.** Once the data point exists, anyone calls `resolve` with a Molpha attestation of the
   bound source. The keeper in `keeper/` pays for one round over x402 (0.1 USDC on devnet), simulates,
   and submits. The program checks the following, then calls `resolve_market`:
   - the Molpha registry is canonical and live, and the source ID matches;
   - enough node signatures, counted as node signers only;
   - the round's time is inside the window;
   - the value is not a void value, and the threshold signature is valid;
   - the rule.
4. **Fallback.** Only if nobody resolves for a day after the data point does the fallback key
   become able to settle the market. Until it does, the data path stays open.

You can create a market in three ways:
- the app's form builder;
- the app's agent tab, which drafts a market from a plain question ("Will SOL close above 70 at
  18:00 UTC?") using Claude Haiku 5.5 with structured output. It can only draft template markets,
  and it asks a question back when the input is ambiguous;
- the MCP server, for agents that create, trade and resolve with no human in the loop.

## Try it

1. Open <https://pm-amm-resolver.vercel.app> with a devnet wallet. The **Faucet** button in the
   status bar sends mock USDC (pm-AMM's hosted devnet faucet).
2. **Markets:** every market here is bound to a source. A market page shows:
   - the bound source, the rule and the timeline;
   - once settled, the `Resolved` event: the signed value, its timestamp, the signer count and who
     submitted it.
3. **Create:** pick a template, or ask the agent. Wallets that sign v1 transactions (Backpack) create
   in one atomic transaction. Others (Phantom, Solflare, Ledger) sign two or three legacy transactions
   in one prompt.
4. **Resolve:** resolution is permissionless. Run the keeper (`keeper/README.md`) or the MCP
   `resolve_market` tool against any market whose data point has passed.

## Templates

A market can only be created from a template. Every template names one point in time, so a cranker
cannot keep buying rounds until one lands on the side it wants. Definitions are in
`sdk/src/catalog/`, and their source bytes match the Molpha Data catalog's (`fixtures/catalog_golden.json`).

| Template | Settles on | Kind |
| --- | --- | --- |
| `hl.candle.close@1` | A Hyperliquid perp candle's close (1h, 4h, 1d) | dated |
| `hl.funding@1` | A perp's funding payment at one UTC hour | dated |
| `hl.openInterest@1` | A perp's open interest at one UTC hour (SOL, BTC, ETH) | live |
| `token.supply@1` | Stablecoin supply at one UTC hour (Solana: USDC, USDT, PYUSD; Ethereum: USDC, USDT, USDS, USDe) | live |
| `sky.savingsRate@1` | Sky Savings Rate (sUSDS) or DSR (sDAI) APY at one UTC hour | live |
| `bls.value@1`, `bls.cpiYoy@1` | CPI-U level or 12-month change for one month (BLS) | dated |
| `fed.target@1` | Fed funds target range after one FOMC meeting | dated |
| `treasury.yield@1` | H.15 Treasury par yield, one tenor and day | dated |
| `rates.overnight@1` | SOFR or EFFR for one day | dated |

There are two kinds of template:
- **Dated** templates name a past, fixed data point in the source itself. They can be resolved any
  time after it exists.
- **Live** templates read the value at round time. For these, the binding has a 2-minute closing
  window starting on the hour, and trading stops a minute before the hour.

Ethereum reads are pinned to the finalized block, 20 minutes back. So their window opens at :20 and
still reads the state at the hour. Parameters and calendars are listed in
[mcp/README.md](mcp/README.md#why-templates).

## On-chain record (devnet)

Every market the program has settled. Values and times come from each market's `Resolved` event.

| Market | Signed value | Round time (UTC) | Result | Resolve transaction |
| --- | --- | --- | --- | --- |
| SOL 1h close above 67.00? | 67.098 | 2026-12-04 11:01:50 | YES | [ZJ9h7p…](https://explorer.solana.com/tx/ZJ9h7pbiFnVqxzwsV1QdKNQaT6ThrVmsD3L3JpnnmZFWCojRPr2J7uCDtMGoafyhvNYrMgXRg7GpudwLYK1FSya?cluster=devnet) |
| SOL 1h close above 67.16? | 66.631 | 2026-12-04 12:01:46 | NO | [27XPsY…](https://explorer.solana.com/tx/27XPsYEwCL1M2Ha3NmLnFdxpfTTt4HqVZUCJEbmEbxszqmbVFF33ynQJwtaP1T9ybqZVpd63iASUHngB4CfveVP8?cluster=devnet) |
| SOL 1h close above 65.90? | 65.998 | 2026-12-04 14:01:59 | YES | [4fFyTP…](https://explorer.solana.com/tx/4fFyTPAeJVUXfKKdBzE6fXb9RDK9hb8UW2yhHbRPbp3LohUF3t9BdhsmFfowWdf3QHhkPQicr9zWKmM2NDmxEnQ5?cluster=devnet) |
| SOL 1h close below 62.80? | 62.11 | 2026-12-04 20:01:20 | YES | [3j6U8a…](https://explorer.solana.com/tx/3j6U8au5bxgZYJnsT4iComKuLWDiLbkKbmLmV6FQ9BiE8aEaPqdK4faVsqc7856rvjm3p2ajaEsjAWM7LsxvDbfE?cluster=devnet) |
| SOL 1h close above 62.78? | 62.11 | 2026-12-04 20:01:13 | NO | [4vYyis…](https://explorer.solana.com/tx/4vYyisf64E4eQw1eiCR4RonWkyj8diK1nhMpJyu2QQqC1ChrCyuAUtDewJ2ii4yKXacS89Von5zhYoDawAiV6VpG?cluster=devnet) |
| BTC open interest above 50750 at 17:00 UTC? | 51,404.6885 BTC | 2026-12-05 17:00:04 | YES | [5xeJRP…](https://explorer.solana.com/tx/5xeJRPmaKNDB9ZE7UaviSMrdM4kjT7mJsgroDfrnjaMPUoCwBK6f7Gx9x3nKdKnk2rC8vsCv56Jfwu3WVZFLpsjx?cluster=devnet) |
| USDC supply on Solana above 8.2B at 20:00 UTC? | 8,228,456,131.49 | 2026-12-05 20:00:03 | YES | [duTjdq…](https://explorer.solana.com/tx/duTjdqYEF8o86MgBMc1XpeGvkdAfQmDNJaqu6EQdCxdQN2vaFWCo7rNiZPtUHmSZZP46t99TdqWLR3nQbgge2FV?cluster=devnet) |
| USDC supply on Ethereum below 45B at 08:00 UTC? | 45,819,353,946.73 | 2026-12-06 08:20:12 | NO | [2DfY7N…](https://explorer.solana.com/tx/2DfY7N8xuJ87rwAGoJuNAe9BjqrcVrXaEsU5DMojiLq6PQzbtBSr7CTaT26LfZfLcKRDuvfbjLhXz4D6U9KMao7B?cluster=devnet) |

Notes on the record:
- **Ethereum supply.** The signed value equals USDC's `totalSupply()` at Ethereum block 26,569,821
  (08:00:11 UTC). That block is the last one at least 20 minutes before the round, as the live
  template intends.
- **Refusals.** The adversarial demo market
  ([`5RufB3…`](https://explorer.solana.com/address/5RufB3JiMcKwcqduboV5vUdhq5xkpmeP9dghGjutPzyX?cluster=devnet))
  shows the program refusing bad attestations:
  - three Molpha rounds signed for a different source, refused with `WrongSource`
    ([4Ybm8d…](https://explorer.solana.com/tx/4Ybm8depjgUhur1iqyxAf3EF4fXViJk73JDSXAVMkSzRMHAHcePnqq7XjNzsjFvAoNgks63trYPAzvwqgy4bvzdT?cluster=devnet));
  - one round below the market's signature floor, refused with `BelowMinSignatures`
    ([3KTMfJ…](https://explorer.solana.com/tx/3KTMfJxek73o4SmmsM3pZvuwE6jFAcqohAskoQA9C6qGr9FnhyJarWPKidYYuriY2CDSgcWX6F7VbJWzaaPkb4U1?cluster=devnet)).
- **Missed windows.** Two earlier Ethereum supply markets (`C5QECg…`, `2tPgDu…`) missed their
  2-minute windows because the machine running the keeper went to sleep. Nobody can resolve them from
  data now. Only their fallback key can, a day after the window. This is the design working as
  intended: a late round is refused (`ObservedTooLate`).

## Why pm-AMM

- **It needs an oracle.** pm-AMM settles through a single `market.authority` key, and the builder kit
  lists an oracle as an open problem. This project needs no change to pm-AMM: the authority is just a
  PDA, and every pm-AMM call is a CPI to the unchanged devnet program.
- **Its expiry is the data point.** pm-AMM ([Paradigm, 2024](https://www.paradigm.xyz/writing/pm-amm))
  is built for outcome tokens that converge to 0 or 1 at a known expiry. Every template turns that
  expiry (`end_ts`) into one dated data point, so the market settles on exactly what it priced.
- **Its standalone markets have no void outcome.** If a source dies, funds are locked. That is why the
  program requires a fallback key and gives it a one-day delay.

## Trust model

What a trader relies on, stated plainly:

- **Molpha's node committee.** On devnet the registry (v5) has 5 nodes, all run by the Molpha team.
  A market sets its own minimum number of node signatures: the app default is 3, and the program's
  floor is 2. The program verifies the aggregate signature against the on-chain registry with
  `molpha-verifier` 0.4.0. A false resolution needs that many nodes to sign a false value. Node
  operators outside the team are not on devnet yet.
- **The fallback key.** Every market has one; pm-AMM has no void outcome, so a dead source would
  otherwise lock the funds. The creator chooses it, and the app defaults it to the creator's own
  wallet. It can settle **either side**, but only after `fallback_after` (at least a day after the
  data point) and only while the market is unresolved. A keeper that resolves within that day always
  settles from data. Check a market's fallback key and time on its page before trading.
- **The program's upgrade authority.** The program is upgradeable on devnet. Its upgrade authority is
  `ChqEaXBMWTAMwpdBrZ1x1wn9rWRZieyRZPjnXy97p9Rv`, the team's deployer.

### Assumptions the program cannot check

- **Pin the source to a time.** Without a closing window (`observe_before = 0`), `resolve` accepts
  any valid round from `observe_after` until the market is resolved. A source that reads a moving
  value then lets a cranker re-roll rounds until one lands on its side.
  - Dated templates avoid this by naming the data point in the source.
  - Live templates avoid it with the binding's window.

  A round outside the window fails `ObservedTooLate`. The gateway stamps every round with the current
  time, so a window nobody used leaves only `fallback_resolve`. Inside a window, rounds can differ. A
  cranker who buys several can pick one, which matters only when the value is within a hair of the
  threshold. The tolerance median and the short window narrow this risk but do not remove it.
  `@molpha/pm-markets`' `checkBinding` reports `pinned: false` for any market whose source is not
  byte-identical to a template, whose trading outlasts the data point, or whose window is not the
  template's. Agent tools refuse those markets.
- **Stablecoin holders can burn supply.** Every SPL mint lets holders burn their own tokens, and so do
  USDS and USDe on Ethereum. Only the issuers can change Ethereum USDC and USDT. With supply just
  above the threshold, someone holding NO can burn the difference after trading closes, at the cost
  of the tokens they burn. This is accepted and documented, not prevented: Solana keeps no past state
  to read from before the close. The app shows this warning on those tokens.
- **`void_values` and `value_kind` are the creator's.** The program cannot parse the source document,
  so it trusts that every fallback word is listed and that the kind matches the output type. The SDK
  derives both from the source, and the keeper warns when they do not match (`bindingWarnings`).
- **Squatting (split creation only).** In one v1 transaction the binding and the market land together.
  The legacy path, or any client that sends `init_binding` and `create_market` separately, makes the
  market ID public in between. Anyone can then create that pm-AMM market first: `create_market`
  fails, and `close_binding` returns the rent. Use random IDs.

## Built for this hackathon, and what is reused

Everything in this repository was written during the hackathon, apart from the pm-AMM app that
`app/` forks. The git history starts on 2026-12-02. It contains:
- `programs/molpha_resolver/`: the resolver program, with its unit tests and the LiteSVM suite in
  `tests/`;
- `sdk/` (`@molpha/pm-markets`): templates, `checkBinding`, the one-transaction create, market reads,
  trade, and `resolve`;
- `keeper/`: a permissionless resolver that pays its own x402 rounds;
- `mcp/` (`@molpha/resolver-mcp`): an MCP server for agents;
- the resolver parts of `app/`: the create flow and agent tab, the resolution panel, the market list,
  `/api/compose`, and the legacy-wallet path;
- the closing window (`observe_before`) and `migrate_binding`, added mid-hackathon and applied to the
  devnet markets that already existed.

What it is built on:
- **Molpha**, built by the same team before the hackathon:
  - the node network, the gateway (x402 rounds) and the registry program
    `MoLFzbM…` on devnet;
  - the `molpha-verifier` 0.4.0 crate (crates.io);
  - `@molpha/sdk` 0.3.0;
  - the Molpha Data source catalog the templates mirror.
- **pm-AMM**, from [sparkfun-labs/pm-amm](https://github.com/sparkfun-labs/pm-amm) at `d5b407b`:
  - the program, unchanged and called by CPI through `idls/pm_amm.json`;
  - `@pm-amm/sdk` 0.2.0;
  - the reference app, which `app/` forks under MIT (`app/LICENSE.pm-amm`). The changes are listed in
    [app/README.md](app/README.md).

## Repository

| Path | What |
| --- | --- |
| `programs/molpha_resolver/` | Anchor program (Rust) |
| `tests/` | LiteSVM suite against the real devnet pm-AMM and Metaplex binaries, a real Molpha registry account and real attestations |
| `sdk/` | `@molpha/pm-markets`, shared by the keeper and the MCP server ([README](sdk/README.md)) |
| `keeper/` | Permissionless resolver ([README](keeper/README.md)) |
| `mcp/` | `@molpha/resolver-mcp` ([README](mcp/README.md)) |
| `app/` | Next.js app, deployed on Vercel ([README](app/README.md)) |
| `fixtures/` | Golden source bytes, recorded rounds and transactions ([README](fixtures/README.md)) |
| `docs/deploy-devnet.md` | Deploy, verify, migrate |

### Instructions

| Instruction | Signer | Does |
| --- | --- | --- |
| `init_binding` | creator | Binds a future pm-AMM `market_id` to its terms. See the list after this table. |
| `begin_binding` | creator | `init_binding` for wallets without v1: same checks, the account sized for `preimage_len`, only the first chunk stored; status `Writing` |
| `append_preimage` | creator | Next chunk of a `Writing` binding; the last one checks `keccak256 == source_id` and makes it `Ready` |
| `close_binding` | creator | Returns the rent of a binding whose market was never created |
| `create_market` | creator | Funds the auth PDA, CPIs `initialize_market` with it signing, sweeps it to 0, creates its fee ATA |
| `resolve` | anyone | Checks registry, source, quorum, window, void values, signature and rule. Details after this table. |
| `fallback_resolve` | fallback key | Only after `fallback_after`, only while unresolved |
| `claim_creator_fees` | anyone | Auth PDA's fee balance → creator's token account |
| `migrate_binding` | anyone (pays the extra rent) | Moves a binding written before `observe_before` existed to the current layout, with no window; refuses anything else (`NotLegacyBinding`) |

`init_binding` stores:
- `source_id`, and the whole preimage (at most 2 KiB) with `keccak256 == source_id`;
- the rule, and `min_signatures` (at least 2);
- `observe_after`, and `observe_before`: 0, or 30 s to 1 h after `observe_after`;
- a required fallback key, with `fallback_after` at least a day after `observe_after`;
- `void_values`.

`resolve` checks, in order, then calls pm-AMM's `resolve_market`:
1. the Molpha registry is canonical and live at the clock;
2. the source ID;
3. the quorum floor, counting node signers only;
4. `observe_after ≤ ts ≤ now + 60 s`, and `ts ≤ observe_before` when a window is set;
5. the value is not a void value;
6. the signature;
7. the rule.

### Creating a market in one v1 transaction

v1 transactions (SIMD-0385: up to 4096 bytes and 64 accounts) are active on devnet and mainnet.
`init_binding` with the whole source plus `create_market` measures:
- 1763 bytes for the 854-byte Hyperliquid source;
- 3085 bytes and 171k CU at the program's limits.

`createMarketV1Message` (`sdk/src/market.ts`) builds the transaction with `@solana/kit`. Two things
to know:
- In v1, an unset compute or loaded-data limit means 0, so both are set in the message config.
- A v1 transaction over 1232 bytes is sent base64.

The app uses the v1 path when the wallet's Wallet Standard `solana:signTransaction` lists version 1.

Without v1, the same market goes out as legacy transactions, signed in one prompt and sent in order:
1. `begin_binding` with the first 700 bytes: 1119 bytes.
2. Middle `append_preimage` chunks, if needed.
3. The last chunk, plus `create_market` and the deposit: 953 to 1044 bytes.

`create_market` refuses a binding until its last byte lands and the keccak matches.

## Build and test

```bash
scripts/fetch-fixtures.sh   # devnet pm-AMM + Metaplex binaries (sha256-pinned)
anchor build --arch v3      # rebuild before tests: LiteSVM loads target/deploy/molpha_resolver.so
cargo test --workspace      # 9 unit + 51 LiteSVM tests
cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings

pnpm -C sdk install && pnpm -C sdk test        # 41 tests
pnpm -C keeper install && pnpm -C keeper test  # 30
pnpm -C mcp install && pnpm -C mcp test        # 32
pnpm -C app install && pnpm -C app test        # 28; pnpm -C app dev for http://localhost:3000
```

`--arch v3` is needed because devnet refuses v0-v2 deploys (SIMD-0500); deploying needs solana-cli
4.x. CI runs the Rust, `sdk`, `keeper` and `mcp` checks on every pull request; the app's tests run
locally, and Vercel builds it.

The LiteSVM suite covers:
- create (v1 and legacy);
- resolve on real attestations;
- every refusal path, including the closing window;
- fallback, fees, and migration of old-layout accounts.

Deploying: [docs/deploy-devnet.md](docs/deploy-devnet.md). In short:
- `scripts/deploy/preflight.sh` runs the read-only checks;
- `scripts/deploy/deploy.sh --yes` deploys;
- `scripts/deploy/verify.sh` compares the on-chain bytes.

## License

[MIT](LICENSE). `app/` is a fork of the pm-AMM reference app and also keeps its upstream MIT notice,
[app/LICENSE.pm-amm](app/LICENSE.pm-amm).
