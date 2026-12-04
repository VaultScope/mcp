# VaultScope MCP (`@vaultscope/mcp`)

Official [Model Context Protocol](https://modelcontextprotocol.io) server for **VaultScope** (`vaultscope.de` / `mcp.vaultscope.dev`).

Exposes both **Streamable HTTP** (`https://mcp.vaultscope.dev/mcp`) and **stdio** transports with public read tools (catalog pricing, OCD application directory, hardware tier compatibility checks, platform docs) plus customer-authenticated OCD container tools using your VaultScope Storefront Bearer JWT.

## Hosted Endpoint

- **Streamable HTTP:** `https://mcp.vaultscope.dev/mcp`
- **Discovery Metadata:** `https://mcp.vaultscope.dev/.well-known/mcp.json`
- **Health Check:** `https://mcp.vaultscope.dev/health`

### Client Configuration (Streamable HTTP)

```json
{
  "mcpServers": {
    "vaultscope": {
      "url": "https://mcp.vaultscope.dev/mcp",
      "headers": {
        "Authorization": "Bearer <OPTIONAL_VAULTSCOPE_STOREFRONT_JWT>"
      }
    }
  }
}
```

### Local Stdio Mode

```bash
npm install
npm run build
VAULTSCOPE_API_URL=https://api.vaultscope.de/api VAULTSCOPE_TOKEN=<OPTIONAL_JWT> node dist/cli.js
```

## Available Tools

| Tool | Auth Required | Purpose |
| --- | --- | --- |
| `vaultscope_list_products` | No | Query live catalog plans across OCD (`Starter €2.49`, `Standard €5.99`, `Pro Stack €9.99`), Dedicated, SFTP Storage, and Cloud VPS. |
| `vaultscope_search_ocd_apps` | No | Search 100+ open-source OCD templates by keyword, category, managed eligibility, or minimum supported tier (`starter`, `standard`, `pro`). |
| `vaultscope_check_tier_compatibility` | No | Check hardware minimums, empirical Pelican verification, SPDX license rules, and tier fit for a template slug. |
| `vaultscope_get_platform_info` | No | Retrieve structured platform documentation (architecture, pricing, `*.vaultscope.dev` TLS domains, compliance, MCP setup). |
| `vaultscope_my_ocd_instances` | Bearer JWT | List your active OCD containers and assigned endpoints. |
| `vaultscope_manage_ocd_power` | Bearer JWT | Trigger `start`, `stop`, or `restart` on an owned OCD container. |
| `vaultscope_list_my_domains` | Bearer JWT | List verified `*.vaultscope.dev` subdomains, custom domains, and quota usage. |

## License

Licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**. See [LICENSE](./LICENSE).
