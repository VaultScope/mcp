#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { VaultScopeApiClient } from './client.js';
import { createVaultScopeMcpServer } from './server.js';

async function main() {
  const apiUrl = process.env.VAULTSCOPE_API_URL || 'https://api.vaultscope.de/api';
  const client = new VaultScopeApiClient({ baseUrl: apiUrl });
  const server = createVaultScopeMcpServer({
    client,
    getBearerToken: () => process.env.VAULTSCOPE_TOKEN?.trim() || undefined,
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[vaultscope-mcp stdio] fatal:', err);
  process.exit(1);
});
