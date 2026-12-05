import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Context } from "./markets.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "molpha-resolver";
export const SERVER_VERSION = "0.1.0";

export const INSTRUCTIONS = `Prediction markets settled by Molpha: pm-AMM YES/NO markets on Solana whose outcome is one published data point (a Hyperliquid candle close, funding rate or open interest at one hour, a BLS CPI figure, the Fed funds target after an FOMC meeting, a Treasury yield, SOFR or EFFR), signed by a quorum of Molpha nodes.

- Start with list_market_templates (rules, deployment, this server's signer and caps), then list_markets.
- To create a market for someone: preview_market first (exact spec, the series' latest published value, duplicates, cost), show it, ask about anything ambiguous instead of guessing, and call create_market only after they confirm.
- create_market takes template parameters only (template, its parameters, op, threshold): the source is pinned to one data point and trading stops before it can be known, so the outcome does not depend on when anyone resolves. Thresholds are in the template's unit (list_market_templates). It refuses a duplicate of an existing market (duplicate_market) unless allowDuplicate.
- Live markets (hl.openInterest@1, token.supply@1, sky.savingsRate@1) read a value that changes over time, so they have a closing window: trading closes a minute before the hour, and a resolving round counts only if signed within 2 minutes after it (resolvableUntil); for Ethereum reads (Ethereum supply, the Sky savings rate) the window opens 20 minutes after the hour, because a round reads the finalized block 20 minutes before it. After that resolve_market no longer buys a round (window_closed); a round signed in time, passed as attestation, still settles it, and without one only the fallback resolver can, a day later. Inside the window several rounds can differ: when the value is within a hair of the threshold, whoever resolves first picks it; say so when you create one. Stablecoin supply can also be pushed down after trading closes: any holder can burn their own tokens (every Solana token, Ethereum USDS and USDe; only the issuers change Ethereum USDC and USDT), so with the supply just above the threshold, whoever wins below it can burn the difference; tell the person before creating one.
- trade_market, resolve_market and redeem_market refuse markets whose source is not pinned (unpinned_market).
- resolve_market buys the Molpha round itself (OWNER_KEYPAIR pays x402), or takes an \`attestation\` from @molpha/mcp's execute_x402_round run on describe_market's \`source\` and \`signaturesRequiredToResolve\`.
- With \`owner\` (or without OWNER_KEYPAIR) write tools return an unsigned transaction: sign it with that wallet and pass it to send_market_transaction within 90 seconds.
- Every write tool takes \`dryRun: true\` to build and simulate without signing or paying.`;

export function createServer(ctx: Context): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, ctx);
  return server;
}
