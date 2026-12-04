#!/usr/bin/env node
/** stdio entry point: `molpha-resolver-mcp`. Configuration is environment only (README). */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { createContext } from "./markets.js";
import { createServer } from "./server.js";

async function main(): Promise<void> {
  const ctx = createContext(loadConfig());
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  // stderr only: stdout is the protocol. The RPC URL is not printed (it may carry an API key).
  console.error(`molpha-resolver-mcp: signer ${ctx.signer?.publicKey.toBase58() ?? "none (unsigned mode)"}${ctx.config.dryRunLocked ? ", dry run locked" : ""}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
