# VaultScope MCP (`@vaultscope/mcp`)

Official **GNU AGPL-3.0-only** [Model Context Protocol](https://modelcontextprotocol.io) server for **VaultScope** (`vaultscope.de` / `mcp.vaultscope.dev`).

Exposes both **Streamable HTTP** (`https://mcp.vaultscope.dev/mcp`) and **stdio** transports backed live by the VAMOS Storefront REST API (`/api/storefront/*`). Public tools work unauthenticated; customer infrastructure control tools accept the caller's own VaultScope Storefront JWT via `Authorization: Bearer <JWT>` without persisting tokens or sessions on the MCP server.

---

## Live Endpoints

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `https://mcp.vaultscope.dev/mcp` | `POST`, `GET`, `DELETE` | MCP Streamable HTTP JSON-RPC endpoint (`enableJsonResponse: true`) & discovery metadata (`GET`) |
| `https://mcp.vaultscope.dev/.well-known/mcp.json` | `GET` | Standard MCP server metadata & capabilities discovery JSON |
| `https://mcp.vaultscope.dev/health` | `GET` | Container healthcheck endpoint (`{ "status": "ok", "service": "vaultscope-mcp" }`) |

---

## Client Configuration

### Streamable HTTP (`mcp.vaultscope.dev`)

Use this configuration in MCP clients supporting remote Streamable HTTP servers:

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

- Omit `Authorization` if you only need public catalog search, app compatibility checks, and platform docs.
- Supply your Storefront JWT (`vs_token`) to unlock customer instance listing, power management, and domain queries.

### Local `stdio` Transport

```bash
npm install
npm run build
VAULTSCOPE_API_URL=https://api.vaultscope.de/api VAULTSCOPE_TOKEN=<OPTIONAL_API_KEY> node dist/cli.js
```

---

## Architecture

- **Stateless per-request MCP server instantiation ([src/index.ts](./src/index.ts)):** Each `POST /mcp` request parses JSON up to `1 MiB` (`MAX_BODY_BYTES`), extracts any `Authorization: Bearer <token>` header, constructs an isolated `McpServer` + `StreamableHTTPServerTransport`, executes the JSON-RPC request, and closes transport/server resources cleanly on response close.
- **VAMOS API Client ([src/client.ts](./src/client.ts)):** Wraps Storefront API calls with a `10_000 ms` `AbortController` timeout and typed `VaultScopeApiError` error translation.
- **Tier Normalization ([src/tiers.ts](./src/tiers.ts)):** Aligns `OCD Container Starter`, `OCD Container Standard`, and `OCD Container Pro Stack` hardware specs with VAMOS app blueprints.

---

## Tools Reference

### Public Read-Only Tools

| Tool | Parameters | Backend Source / Logic |
| --- | --- | --- |
| `vaultscope_list_products` | `category?: 'all' \| 'odp' \| 'dedicated' \| 'storage' \| 'vps'` | `GET /storefront/catalog` — lists visible plans, specs, stock, billing cycle, trial days, and EUR pricing. |
| `vaultscope_search_ocd_apps` | `query?`, `category?`, `min_tier?: 'starter' \| 'standard' \| 'pro'`, `managed_only?`, `limit?` (`1..100`, default `25`) | `GET /storefront/ocd/apps` — filters templates by keyword, category, managed hosting eligibility, and minimum tier. |
| `vaultscope_check_tier_compatibility` | `slug` (required), `tier?: 'starter' \| 'standard' \| 'pro'` | `GET /storefront/ocd/apps/:slug` — evaluates CPU/RAM/disk minimums, SPDX license rules, and Pelican egg verification. |
| `vaultscope_get_platform_info` | `topic?: 'overview' \| 'ocd' \| 'pricing' \| 'domains' \| 'mcp' \| 'compliance'` | Built-in structured docs ([src/platformDocs.ts](./src/platformDocs.ts)). |

### Customer-Authenticated Tools (`Authorization: Bearer <Storefront JWT>`)

| Tool | Parameters | Backend Source |
| --- | --- | --- |
| `vaultscope_my_ocd_instances` | _(none)_ | `GET /storefront/services` (filtered to OCD services) — returns container status, hostname, and template slug. |
| `vaultscope_manage_ocd_power` | `service_id` (UUID), `action: 'start' \| 'stop' \| 'restart'` | `POST /storefront/services/:id/:action` — triggers Wings daemon power control. |
| `vaultscope_list_my_domains` | `service_id?` (optional UUID) | `GET /storefront/ocd/domains` — returns `*.vaultscope.dev` subdomains, custom domains, and quota usage. |

---

## Resources & Prompts

| Type | URI / Name | Description |
| --- | --- | --- |
| Resource | `vaultscope://catalog/products` | Live JSON snapshot of all public catalog products. |
| Resource | `vaultscope://ocd/templates` | Live JSON snapshot of all OCD open-source application templates. |
| Resource | `vaultscope://docs/overview` | Combined JSON summary of platform overview, OCD specs, pricing, and domain rules. |
| Prompt | `recommend-ocd-stack` (`workload`) | Generates a guided prompt instructing the assistant to verify app templates, SPDX licensing, tier fit, and `*.vaultscope.dev` setup. |

---

## Environment Variables

| Variable | Mode | Default | Description |
| --- | --- | --- | --- |
| `PORT` | HTTP | `3002` | Listening TCP port (`0.0.0.0:${PORT}`). |
| `VAULTSCOPE_API_URL` | HTTP / stdio | `http://10.20.10.81:8000/api` (HTTP) / `https://api.vaultscope.de/api` (stdio) | Base URL of the VAMOS `/api` backend (`docker-compose.prod.yml` sets `http://vaultscope-api:3000/api`). |
| `VAULTSCOPE_PUBLIC_MCP_URL` | HTTP | `https://mcp.vaultscope.dev/mcp` | Advertised public Streamable HTTP URL returned in `/.well-known/mcp.json`. |
| `VAULTSCOPE_TOKEN` | stdio | _(unset)_ | Optional VaultScope API key (`vs_live_...`) for account tools over stdio. The key needs the `api` channel, because stdio calls reach the API directly. |
| `VAULTSCOPE_MCP_GATEWAY_SECRET` | http | _(unset)_ | Hosted deployment only. Must equal the API's `MCP_GATEWAY_SECRET` (32+ chars) so keys restricted to the `mcp` channel are accepted. |

---

## Production Deployment (`VaultScope-APP` + Edge Caddy)

1. **Application Host (`VaultScope-APP`, `10.20.10.81`):**
   - Deployed at `/opt/vaultscope/VaultScope-MCP` using:
     ```bash
     docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
     ```
   - Connects directly to VAMOS over the internal Docker bridge network (`vaultscope_vaultscope-internal` -> `http://vaultscope-api:3000/api`).
   - UFW restricts TCP `3002` ingress strictly to `VaultScope Storefront Edge` (`10.20.10.80`).
2. **Edge Proxy & DNS (`VaultScope Storefront Edge`, `10.20.10.80` / `176.9.0.171`):**
   - Cloudflare `A` record `mcp.vaultscope.dev -> 176.9.0.171` (`proxied: false`, `TTL: 300`).
   - Edge Caddy terminates TLS automatically and proxies `mcp.vaultscope.dev` to `10.20.10.81:3002` with `flush_interval -1` for Streamable HTTP compatibility.

---

## Development & Verification

```bash
npm ci
npm run build
npm test
```

- Automated tests ([src/server.test.ts](./src/server.test.ts)) run with Vitest against `createHttpMcpServer` using a mocked `VaultScopeApiClient` to verify `/health`, `/.well-known/mcp.json`, MCP `initialize`, `tools/list`, public tool calls, and Bearer token forwarding vs. unauthenticated rejection.

---

## License

Licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**. See [LICENSE](./LICENSE).
