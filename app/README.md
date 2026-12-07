# Web app

Next.js app for resolver markets on devnet: create a market bound to a Hyperliquid candle, trade it
with pm-AMM's own screens, and see how it settled.

It is a fork of the [pm-AMM reference app](https://github.com/sparkfun-labs/pm-amm/tree/main/app)
(MIT, `LICENSE.pm-amm`) at `d5b407b`, on the published `@pm-amm/sdk` 0.2.0. Changes from upstream:
- **Market list:** only markets with a live resolver `Binding` are listed.
- **Create (`/create`):** builds `init_binding` + `create_market` + `deposit_liquidity` as one v1
  transaction (`src/lib/resolver/`, a browser port of the keeper's builder).
- **Market page:** a resolution panel shows the bound source, the rule, the timeline and, once
  settled, the `Resolved` event (signed value, timestamp, signatures, submitter).
- **Removed:** vault, group and admin pages; the Redis price history; and the server faucet. The
  faucet button calls pm-AMM's hosted devnet faucet instead.

## Wallets

A wallet that signs **v1** transactions through Wallet Standard (`solana:signTransaction` listing
version 1, e.g. Backpack) creates a market in one atomic transaction. Any other wallet (Phantom,
Solflare, Ledger) gets the legacy fallback: two or three transactions signed in one prompt and sent
in order (`begin_binding`, then `append_preimage` + `create_market`; see the root README). Trading
and liquidity are legacy transactions and work with any wallet.

## Run

```bash
pnpm install
pnpm dev            # http://localhost:3000, devnet
pnpm test           # builder parity with fixtures/keeper_create_v1.json, wallet gate
pnpm build
```

| Env | Default |
|---|---|
| `SOLANA_RPC_URL` | `https://api.devnet.solana.com`. Server-only secret: the RPC that `/api/rpc` forwards to, e.g. a Helius URL with `?api-key=`. Set it in Vercel as a Sensitive variable, never as `NEXT_PUBLIC_…`. |
| `NEXT_PUBLIC_RPC_URL` | unset: the browser calls this app's `/api/rpc`. Set it only for a local validator; it is compiled into the bundle. |
| `NEXT_PUBLIC_WS_URL` | the cluster's public websocket (`wss://api.devnet.solana.com`), used for transaction confirmations. |
| `NEXT_PUBLIC_RESOLVER_PROGRAM_ID` | from `src/lib/resolver/idl/molpha_resolver.json` |
| `NEXT_PUBLIC_USDC_MINT` | pm-AMM devnet mUSDC |
| `NEXT_PUBLIC_FAUCET_URL` | `https://pm-amm-devnet.vercel.app/api/faucet` |
| `NEXT_PUBLIC_DEV_WALLET_SECRET` | unset. For local testing only: a throwaway keypair's JSON array, which auto-connects and signs, v1 included. It is shipped to the browser, so never use a real key. |

The browser never sees the RPC key. `/api/rpc` forwards standard Solana JSON-RPC methods (reads,
`simulateTransaction`, `sendTransaction`; the list is in `src/lib/rpc-proxy.ts`) to `SOLANA_RPC_URL`.
It refuses other sites' pages and rate-limits each IP. Websocket subscriptions go to the public
endpoint, which needs no key.

Markets are settled by the keeper (`../keeper`), not by the app.
