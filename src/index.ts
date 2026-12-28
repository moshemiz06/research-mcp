#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { runCli } from "./cli.js";
import { createResearchServer } from "./server.js";

async function main(): Promise<void> {
  if (process.argv.length > 2) {
    await runCli(process.argv.slice(2));
    return;
  }
  const server = createResearchServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("[research-mcp] fatal:", err);
  process.exit(1);
});
