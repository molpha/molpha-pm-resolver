import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Context } from "./markets.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "molpha-resolver";
export const SERVER_VERSION = "0.1.0";

export const INSTRUCTIONS = `Prediction markets settled by Molpha: pm-AMM YES/NO markets on Solana whose outcome is one Hyperliquid candle close, signed by a quorum of Molpha nodes.

- Start with list_market_templates (rules, deployment, this server's signer and caps), then list_markets.
- To create a market for someone: preview_market first (exact spec, the series' latest closed value, duplicates, cost), show it, ask about anything ambiguous instead of guessing, and call create_market only after they confirm.
- create_market takes template parameters only (coin, interval, closesAt, op, threshold): the source is pinned to one candle, so the outcome does not depend on when anyone resolves. It refuses a duplicate of an existing market (duplicate_market) unless allowDuplicate.
- trade_market, resolve_market and redeem_market refuse markets whose source is not pinned (unpinned_market).
- resolve_market buys the Molpha round itself (OWNER_KEYPAIR pays x402), or takes an \`attestation\` from @molpha/mcp's execute_x402_round run on describe_market's \`source\` and \`signaturesRequiredToResolve\`.
- With \`owner\` (or without OWNER_KEYPAIR) write tools return an unsigned transaction: sign it with that wallet and pass it to send_market_transaction within 90 seconds.
- Every write tool takes \`dryRun: true\` to build and simulate without signing or paying.`;

export function createServer(ctx: Context): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  registerTools(server, ctx);
  return server;
}
