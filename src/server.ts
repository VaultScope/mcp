import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { VaultScopeApiClient, VaultScopeApiError } from './client.js';
import { getPlatformDocumentation, type PlatformTopic } from './platformDocs.js';
import { buildTierCompatibilityReport, resolveVerifiedMinTier, type OcdTierKey } from './tiers.js';

export interface CreateServerOptions {
  client: VaultScopeApiClient;
  getBearerToken: () => string | undefined;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

function handleToolError(err: unknown) {
  if (err instanceof VaultScopeApiError) {
    return jsonTextResult({ error: err.message, status: err.status }, true);
  }
  const message = err instanceof Error ? err.message : 'Unexpected MCP tool error';
  return jsonTextResult({ error: message }, true);
}

function requireBearerToken(getBearerToken: () => string | undefined): string | null {
  const tok = getBearerToken()?.trim();
  return tok ? tok : null;
}

/** Builds an isolated McpServer instance wired to VaultScope Storefront APIs. */
export function createVaultScopeMcpServer({ client, getBearerToken }: CreateServerOptions): McpServer {
  const server = new McpServer(
    {
      name: 'vaultscope-mcp',
      version: '1.0.0',
    },
    {
      instructions:
        'Use public tools to explore VaultScope pricing, OCD tiers, app compatibility, and documentation. Customer service/power/domain tools require an Authorization: Bearer <Storefront JWT> header.',
    },
  );

  // ── 1. Public Read-Only Tools ───────────────────────────────────────────────

  server.registerTool(
    'vaultscope_list_products',
    {
      title: 'List VaultScope Products & OCD Tiers',
      description:
        'List visible VaultScope products (OCD Container Starter €2.49, Standard €5.99, Pro Stack €9.99, Dedicated Servers, SFTP Storage, Cloud VPS) with live specs and pricing.',
      inputSchema: {
        category: z
          .enum(['all', 'odp', 'dedicated', 'storage', 'vps'])
          .optional()
          .describe("Filter by product category ('all', 'odp', 'dedicated', 'storage', 'vps')."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ category }) => {
      try {
        const all = await client.listCatalog();
        const catFilter = (category ?? 'all').toLowerCase();
        const filtered =
          catFilter === 'all'
            ? all
            : all.filter((p) => String(p.category ?? '').toLowerCase() === catFilter);

        return jsonTextResult({
          count: filtered.length,
          products: filtered.map((p) => ({
            id: p.id,
            name: p.name,
            category: p.category,
            target: p.target,
            price_eur: Number(p.price ?? 0),
            billing_cycle: p.billing_cycle,
            trial_days: p.trial_days ?? 0,
            stock: p.stock,
            specs: p.specs,
          })),
        });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_search_ocd_apps',
    {
      title: 'Search VaultScope OCD Application Catalog',
      description:
        'Search 100+ open-source OCD application blueprints and verified Pelican runtimes by keyword, category, managed hosting availability, or minimum supported tier.',
      inputSchema: {
        query: z.string().max(100).optional().describe('Search keyword (name, slug, category, license, or description).'),
        category: z.string().max(80).optional().describe('Exact category filter (e.g., "Relational Database", "Developer Runtimes").'),
        min_tier: z
          .enum(['starter', 'standard', 'pro'])
          .optional()
          .describe("List apps whose minimum supported tier equals 'starter', 'standard', or 'pro'."),
        managed_only: z.boolean().optional().describe('If true, return only Managed Commercial Cloud apps.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return (default 25).'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ query, category, min_tier, managed_only, limit }) => {
      try {
        const apps = await client.listOcdApps();
        const q = query?.trim().toLowerCase() || '';
        const cat = category?.trim().toLowerCase() || '';

        const filtered = apps
          .map((app) => ({ app, verifiedMinTier: resolveVerifiedMinTier(app) }))
          .filter(({ app, verifiedMinTier }) => {
            if (managed_only && !app.allow_managed_commercial) return false;
            if (cat && app.category.toLowerCase() !== cat) return false;
            if (min_tier && verifiedMinTier !== min_tier) return false;
            if (q) {
              const hay = `${app.name} ${app.slug} ${app.category} ${app.spdx_license} ${app.description}`.toLowerCase();
              if (!hay.includes(q)) return false;
            }
            return true;
          });

        const capped = filtered.slice(0, limit ?? 25);
        return jsonTextResult({
          total_matching: filtered.length,
          returned: capped.length,
          apps: capped.map(({ app, verifiedMinTier }) => ({
            slug: app.slug,
            name: app.name,
            category: app.category,
            image: `${app.image_repo}:${app.default_tag}`,
            default_port: app.default_port,
            spdx_license: app.spdx_license,
            allow_managed_commercial: app.allow_managed_commercial,
            allow_byo_vps: app.allow_byo_vps,
            verified_min_tier: verifiedMinTier,
            min_cpu_cores: Number(app.min_cpu_cores),
            min_ram_mb: app.min_ram_mb,
            min_disk_gb: app.min_disk_gb,
            pelican_egg_id: app.compose_template?.pelican_egg_id ?? null,
          })),
        });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_check_tier_compatibility',
    {
      title: 'Check OCD App Tier Compatibility',
      description:
        'Evaluate hardware requirements, empirical Pelican egg verification, license rules, and minimum supported tier for a specific OCD app slug.',
      inputSchema: {
        slug: z.string().min(1).max(80).describe('OCD application template slug (e.g. "postgres", "nodvard-deck", "ollama", "go").'),
        tier: z
          .enum(['starter', 'standard', 'pro'])
          .optional()
          .describe('Optional target tier to check compatibility against.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ slug, tier }) => {
      try {
        const app = await client.getOcdApp(slug);
        const report = buildTierCompatibilityReport(app, tier as OcdTierKey | undefined);
        return jsonTextResult(report);
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_get_platform_info',
    {
      title: 'Get VaultScope Platform & Architecture Info',
      description:
        'Retrieve structured documentation covering VaultScope infrastructure overview, OCD Pelican platform, fair pricing, *.vaultscope.dev domains, MCP setup, and licensing compliance.',
      inputSchema: {
        topic: z
          .enum(['overview', 'ocd', 'pricing', 'domains', 'mcp', 'compliance'])
          .optional()
          .describe('Documentation topic to retrieve (default "overview").'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ topic }) => jsonTextResult(getPlatformDocumentation((topic ?? 'overview') as PlatformTopic)),
  );

  // ── 2. Authenticated Customer Control-Plane Tools ───────────────────────────

  server.registerTool(
    'vaultscope_my_ocd_instances',
    {
      title: 'List Customer OCD Instances (Authenticated)',
      description:
        'List the authenticated customer\'s OCD container instances and active hostnames. Requires Authorization: Bearer <Storefront JWT>.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const token = requireBearerToken(getBearerToken);
      if (!token) {
        return jsonTextResult(
          { error: 'Authentication required: provide an Authorization: Bearer <VaultScope Storefront JWT> header.' },
          true,
        );
      }
      try {
        const services = await client.listMyServices(token);
        const ocdServices = services.filter((s) => {
          const slug = s.ocd_template_slug;
          const name = String(s.name ?? '').toLowerCase();
          return Boolean(slug) || name.includes('ocd') || s.ocd_group_id != null;
        });
        return jsonTextResult({
          count: ocdServices.length,
          instances: ocdServices.map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
            hostname: s.hostname,
            ocd_template_slug: s.ocd_template_slug ?? null,
            created_at: s.created_at,
          })),
        });
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_manage_ocd_power',
    {
      title: 'Manage OCD Container Power (Authenticated)',
      description:
        'Send a start, stop, or restart signal to an owned OCD container instance. Requires Authorization: Bearer <Storefront JWT>.',
      inputSchema: {
        service_id: z.string().regex(UUID_REGEX, 'service_id must be a valid UUID').describe('Customer service UUID.'),
        action: z.enum(['start', 'stop', 'restart']).describe('Power signal to send cleanly.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ service_id, action }) => {
      const token = requireBearerToken(getBearerToken);
      if (!token) {
        return jsonTextResult(
          { error: 'Authentication required: provide an Authorization: Bearer <VaultScope Storefront JWT> header.' },
          true,
        );
      }
      try {
        const res = await client.triggerServicePower(service_id, action, token);
        return jsonTextResult(res);
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_list_my_domains',
    {
      title: 'List Customer OCD Domains & Quotas (Authenticated)',
      description:
        'List verified *.vaultscope.dev subdomains, custom domains, TLS status, and remaining domain quota. Requires Authorization: Bearer <Storefront JWT>.',
      inputSchema: {
        service_id: z.string().regex(UUID_REGEX).optional().describe('Optional service UUID to filter domains.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ service_id }) => {
      const token = requireBearerToken(getBearerToken);
      if (!token) {
        return jsonTextResult(
          { error: 'Authentication required: provide an Authorization: Bearer <VaultScope Storefront JWT> header.' },
          true,
        );
      }
      try {
        const data = await client.listMyOcdDomains(token);
        if (service_id && Array.isArray(data.domains)) {
          return jsonTextResult({
            ...data,
            domains: data.domains.filter((d: Record<string, unknown>) => d.service_id === service_id),
          });
        }
        return jsonTextResult(data);
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  // ── 3. MCP Resources ────────────────────────────────────────────────────────

  server.registerResource(
    'catalog-products',
    'vaultscope://catalog/products',
    {
      title: 'VaultScope Product Catalog',
      description: 'Live retail product catalog including OCD tiers, Dedicated servers, and SFTP storage.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const products = await client.listCatalog();
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(products, null, 2) }],
      };
    },
  );

  server.registerResource(
    'ocd-templates',
    'vaultscope://ocd/templates',
    {
      title: 'VaultScope OCD Application Templates',
      description: 'Live catalog of 100+ open-source blueprints and verified Pelican runtimes with tier verification.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const apps = await client.listOcdApps();
      return {
        contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(apps, null, 2) }],
      };
    },
  );

  server.registerResource(
    'platform-overview',
    'vaultscope://docs/overview',
    {
      title: 'VaultScope Platform Overview',
      description: 'Structured platform overview, tier pricing, domain architecture, and licensing compliance rules.',
      mimeType: 'application/json',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'application/json',
          text: JSON.stringify(
            {
              overview: getPlatformDocumentation('overview'),
              ocd: getPlatformDocumentation('ocd'),
              pricing: getPlatformDocumentation('pricing'),
              domains: getPlatformDocumentation('domains'),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  // ── 4. MCP Prompts ──────────────────────────────────────────────────────────

  server.registerPrompt(
    'recommend-ocd-stack',
    {
      title: 'Recommend a VaultScope OCD Deployment Stack',
      description: 'Guide users in selecting the best OCD container tier, verified template, and *.vaultscope.dev routing setup.',
      argsSchema: {
        workload: z.string().describe('Workload description (e.g. "PostgreSQL + Forgejo", "Python worker", "Ghost blog").'),
      },
    },
    ({ workload }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Help me deploy "${workload}" on VaultScope OCD. First call vaultscope_search_ocd_apps and vaultscope_check_tier_compatibility to check managed availability, SPDX license compliance, and minimum tier (Starter €2.49, Standard €5.99, or Pro Stack €9.99). Summarize recommended plan specs, subdomain HTTPS setup on *.vaultscope.dev, and checkout URL https://vaultscope.de/deploy.`,
          },
        },
      ],
    }),
  );

  return server;
}
