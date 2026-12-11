import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UUID_REGEX, VaultScopeApiClient, VaultScopeApiError } from './client.js';
import { getPlatformDocumentation, type PlatformTopic } from './platformDocs.js';
import { buildTierCompatibilityReport, resolveVerifiedMinTier, type OcdTierKey } from './tiers.js';

export interface CreateServerOptions {
  client: VaultScopeApiClient;
  getBearerToken: () => string | undefined;
}

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,79}$/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const OCD_TIER_TARGETS: Record<OcdTierKey, string> = {
  starter: 'ocd-starter',
  standard: 'ocd-standard',
  pro: 'ocd-pro',
};

export const TOOL_NAMES = [
  'vaultscope_list_products',
  'vaultscope_search_ocd_apps',
  'vaultscope_check_tier_compatibility',
  'vaultscope_get_platform_info',
  'vaultscope_get_dedicated_options',
  'vaultscope_quote_dedicated',
  'vaultscope_whoami',
  'vaultscope_recent_activity',
  'vaultscope_list_services',
  'vaultscope_get_service',
  'vaultscope_service_power',
  'vaultscope_cancel_service',
  'vaultscope_reinstall_service',
  'vaultscope_my_ocd_instances',
  'vaultscope_manage_ocd_power',
  'vaultscope_get_ocd_logs',
  'vaultscope_update_ocd_env',
  'vaultscope_list_ocd_groups',
  'vaultscope_list_ocd_nodes',
  'vaultscope_list_my_domains',
  'vaultscope_add_ocd_domain',
  'vaultscope_verify_ocd_domain',
  'vaultscope_order_ocd_app',
  'vaultscope_order_product',
  'vaultscope_check_coupon',
  'vaultscope_list_invoices',
  'vaultscope_billing_overview',
  'vaultscope_list_tickets',
  'vaultscope_get_ticket',
  'vaultscope_create_ticket',
  'vaultscope_reply_ticket',
] as const;

/** Mirrors the API's reinstall allowlist (routes/storefront/services.rs). */
const REINSTALL_IMAGES = [
  'ubuntu-22.04',
  'ubuntu-24.04',
  'debian-11',
  'debian-12',
  'centos-stream-9',
  'almalinux-9',
  'rockylinux-9',
  'fedora-39',
  'fedora-40',
] as const;

const uuidField = (what: string) => z.string().regex(UUID_REGEX, `${what} must be a valid UUID`);

type Json = Record<string, unknown>;

function jsonTextResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    isError,
  };
}

const ERROR_HINTS: Record<number, string> = {
  401: 'The API key is missing, revoked or expired. Create a new key under Dashboard > API keys.',
  403: 'The API key lacks the permission or channel this tool needs. Check it with vaultscope_whoami and adjust the key under Dashboard > API keys.',
};

function handleToolError(err: unknown) {
  if (err instanceof VaultScopeApiError) {
    // Paid orders placed with a key return 402 + checkout link: a successful outcome.
    if (err.status === 402 && err.body?.checkout_url) {
      return jsonTextResult({
        ...err.body,
        next_step:
          'Give the user checkout_url. They pay in the browser; provisioning starts automatically after payment. The link expires at expires_at.',
      });
    }
    const hint = ERROR_HINTS[err.status];
    return jsonTextResult({ error: err.message, status: err.status, ...(hint ? { hint } : {}) }, true);
  }
  const message = err instanceof Error ? err.message : 'Unexpected MCP tool error';
  return jsonTextResult({ error: message }, true);
}

const AUTH_REQUIRED = () =>
  jsonTextResult(
    {
      error:
        'Authentication required: send Authorization: Bearer <VaultScope API key (vs_live_...)>. Create a key under Dashboard > API keys with the MCP channel enabled.',
    },
    true,
  );

const CONFIRM_REQUIRED = (what: string) =>
  jsonTextResult(
    { error: `Confirmation required: ${what}. Ask the user, then call again with confirm: true.` },
    true,
  );

function pick(obj: Json, keys: string[]): Json {
  const out: Json = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

const SERVICE_FIELDS = [
  'id',
  'name',
  'status',
  'hostname',
  'ip_address',
  'category',
  'product_name',
  'billing_cycle',
  'price',
  'next_due_date',
  'cancel_at_period_end',
  'is_trial',
  'trial_ends_at',
  'ocd_template_slug',
  'ocd_group_id',
  'created_at',
];

const SECRET_FIELDS = new Set(['password', 'root_password', 'credentials', 'sftp_password', 'ipmi_password']);

function isOcdService(s: Json): boolean {
  const name = String(s.name ?? '').toLowerCase();
  return Boolean(s.ocd_template_slug) || s.ocd_group_id != null || name.includes('ocd');
}

/** Builds an isolated McpServer instance wired to VaultScope Storefront APIs. */
export function createVaultScopeMcpServer({ client, getBearerToken }: CreateServerOptions): McpServer {
  const server = new McpServer(
    { name: 'vaultscope-mcp', version: '1.1.0' },
    {
      instructions: [
        'VaultScope MCP covers every product line: OCD container apps, cloud/VPS servers, dedicated servers and SFTP storage, plus orders, billing and support.',
        'Generic tools (list_services, get_service, service_power, reinstall_service, cancel_service, order_product) work for every service type; tools named *_ocd_* only apply to OCD container apps.',
        'Public tools (products, app search, tier checks, platform info) need no authentication.',
        'Account tools need Authorization: Bearer <VaultScope API key>. Call vaultscope_whoami first to see the key’s permissions and only offer actions it allows.',
        'Ordering never charges a card: paid orders return a checkout_url for the user to open; free/trial orders provision immediately.',
        'Tools that interrupt or change things (cancel_service, service_power stop/kill, reinstall_service, update_ocd_env) need confirm: true. Ask the user before setting it.',
      ].join(' '),
    },
  );

  /** Runs an authenticated tool body with the caller's token and maps errors. */
  const run = async (fn: (token: string) => Promise<unknown>) => {
    const token = getBearerToken()?.trim();
    if (!token) return AUTH_REQUIRED();
    try {
      return jsonTextResult(await fn(token));
    } catch (err) {
      return handleToolError(err);
    }
  };

  const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

  // ── 1. Public read-only tools ─────────────────────────────────────────

  server.registerTool(
    'vaultscope_list_products',
    {
      title: 'List VaultScope Products & OCD Tiers',
      description:
        'List orderable VaultScope products (OCD container tiers, dedicated servers, SFTP storage, Cloud VPS) with live specs, prices, trial days and stock. Use the returned id as product_id when ordering.',
      inputSchema: {
        category: z
          .enum(['all', 'odp', 'dedicated', 'storage', 'vps'])
          .optional()
          .describe("Filter by product category ('odp' = OCD containers)."),
      },
      annotations: RO,
    },
    async ({ category }) => {
      try {
        const all = await client.listCatalog();
        const catFilter = (category ?? 'all').toLowerCase();
        const filtered =
          catFilter === 'all' ? all : all.filter((p) => String(p.category ?? '').toLowerCase() === catFilter);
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
        'Search open-source OCD application blueprints and verified Pelican runtimes by keyword, category, managed hosting availability, or minimum supported tier.',
      inputSchema: {
        query: z.string().max(100).optional().describe('Search keyword (name, slug, category, license, or description).'),
        category: z
          .string()
          .max(80)
          .optional()
          .describe('Exact category filter (e.g., "Relational Database", "Developer Runtimes").'),
        min_tier: z
          .enum(['starter', 'standard', 'pro'])
          .optional()
          .describe("List apps whose minimum supported tier equals 'starter', 'standard', or 'pro'."),
        managed_only: z.boolean().optional().describe('If true, return only apps available on managed VaultScope nodes.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum items to return (default 25).'),
      },
      annotations: RO,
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
        'Evaluate hardware requirements, Pelican egg verification, license rules, and minimum supported tier for a specific OCD app slug.',
      inputSchema: {
        slug: z
          .string()
          .trim()
          .toLowerCase()
          .regex(SLUG_REGEX, 'slug must match ^[a-z0-9][a-z0-9-]{0,79}$')
          .describe('OCD application template slug (e.g. "postgres", "nodvard-deck", "ollama", "go").'),
        tier: z.enum(['starter', 'standard', 'pro']).optional().describe('Optional target tier to check against.'),
      },
      annotations: RO,
    },
    async ({ slug, tier }) => {
      try {
        const app = await client.getOcdApp(slug);
        return jsonTextResult(buildTierCompatibilityReport(app, tier as OcdTierKey | undefined));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_get_platform_info',
    {
      title: 'Get VaultScope Platform Info',
      description:
        'Structured information on VaultScope locations, OCD, pricing, *.vaultscope.dev domains, MCP authentication and permissions, and licensing.',
      inputSchema: {
        topic: z
          .enum(['overview', 'ocd', 'pricing', 'domains', 'mcp', 'compliance'])
          .optional()
          .describe('Topic to retrieve (default "overview").'),
      },
      annotations: RO,
    },
    async ({ topic }) => jsonTextResult(getPlatformDocumentation((topic ?? 'overview') as PlatformTopic)),
  );

  server.registerTool(
    'vaultscope_get_dedicated_options',
    {
      title: 'Get Dedicated Server Configuration Options',
      description:
        'List billing cycles and configurable options (RAM, disks, OS, bandwidth) with prices for a configurable dedicated server. Pass the chosen values as billing_cycle and config_options to vaultscope_order_product.',
      inputSchema: { product_id: uuidField('product_id').describe('Dedicated product id from vaultscope_list_products.') },
      annotations: { ...RO, openWorldHint: true },
    },
    async ({ product_id }) => {
      try {
        return jsonTextResult(await client.getDedicatedOptions(product_id));
      } catch (err) {
        return handleToolError(err);
      }
    },
  );

  server.registerTool(
    'vaultscope_quote_dedicated',
    {
      title: 'Price a Dedicated Server Configuration',
      description:
        'Get the exact price (setup, recurring, tax) for a dedicated server with chosen options before ordering. Use the option ids from vaultscope_get_dedicated_options. Needs orders:create.',
      inputSchema: {
        product_id: uuidField('product_id'),
        billing_cycle: z.string().max(20).optional().describe('e.g. "monthly"; default is the product default.'),
        config_options: z
          .record(z.string().max(64), z.number().int().min(0))
          .optional()
          .describe('Option id → chosen value id, from vaultscope_get_dedicated_options.'),
      },
      annotations: { ...RO, openWorldHint: true },
    },
    async ({ product_id, billing_cycle, config_options }) =>
      run((token) => client.quoteDedicated(product_id, token, { billing_cycle, config_options })),
  );

  // ── 2. Account ────────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_whoami',
    {
      title: 'Show API Key Permissions',
      description:
        'Show the calling API key: name, granted permissions (expanded), types (where the key may be used: "api", "mcp" or both), via (how this call arrived, here "mcp") and expiry. Call this first to learn which account tools are allowed.',
      inputSchema: {},
      annotations: RO,
    },
    async () => run((token) => client.getKeyInfo(token)),
  );

  server.registerTool(
    'vaultscope_recent_activity',
    {
      title: 'Recent Account Activity',
      description: 'List recent account activity (orders, power actions, logins, key changes). Needs account:read.',
      inputSchema: { limit: z.number().int().min(1).max(100).optional().describe('Entries to return (default 20).') },
      annotations: RO,
    },
    async ({ limit }) => run((token) => client.listActivity(token, limit ?? 20)),
  );

  // ── 3. Services ───────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_list_services',
    {
      title: 'List My Services',
      description:
        'List all services on the account (OCD apps, dedicated servers, SFTP storage, VPS) with status, hostname and renewal info. Needs services:read.',
      inputSchema: {
        status: z.string().max(40).optional().describe('Only services with this status (e.g. "active", "suspended").'),
        query: z.string().max(100).optional().describe('Filter by name or hostname substring.'),
      },
      annotations: RO,
    },
    async ({ status, query }) =>
      run(async (token) => {
        const services = await client.listMyServices(token);
        const q = query?.trim().toLowerCase();
        const filtered = services.filter((s) => {
          if (status && String(s.status ?? '').toLowerCase() !== status.toLowerCase()) return false;
          if (q && !`${s.name ?? ''} ${s.hostname ?? ''}`.toLowerCase().includes(q)) return false;
          return true;
        });
        return { count: filtered.length, services: filtered.map((s) => pick(s, SERVICE_FIELDS)) };
      }),
  );

  server.registerTool(
    'vaultscope_get_service',
    {
      title: 'Get Service Details',
      description:
        'Full details for one service: status, plan, network, renewal and provisioning state. Needs services:read. Never returns passwords.',
      inputSchema: { service_id: uuidField('service_id') },
      annotations: RO,
    },
    async ({ service_id }) =>
      run(async (token) => {
        const svc = await client.getService(service_id, token);
        return Object.fromEntries(Object.entries(svc).filter(([k]) => !SECRET_FIELDS.has(k)));
      }),
  );

  server.registerTool(
    'vaultscope_service_power',
    {
      title: 'Power Action on Any Service',
      description:
        'Start, stop, restart or force-kill a service (OCD app, dedicated server, VPS). stop and kill interrupt the workload and need confirm: true. Needs services:power.',
      inputSchema: {
        service_id: uuidField('service_id'),
        action: z.enum(['start', 'stop', 'restart', 'kill']).describe('kill = hard power-off without graceful shutdown.'),
        confirm: z.boolean().optional().describe('Required (true) for stop and kill.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ service_id, action, confirm }) => {
      if ((action === 'stop' || action === 'kill') && confirm !== true) {
        return CONFIRM_REQUIRED(`${action} interrupts the running workload`);
      }
      return run((token) => client.triggerServicePower(service_id, action, token));
    },
  );

  server.registerTool(
    'vaultscope_cancel_service',
    {
      title: 'Cancel or Resume a Service',
      description:
        'Schedule cancellation at the end of the paid period (cancel) or withdraw a scheduled cancellation (resume). Data is deleted after the service ends. Needs services:manage.',
      inputSchema: {
        service_id: uuidField('service_id'),
        action: z.enum(['cancel', 'resume']),
        confirm: z.boolean().optional().describe('Required (true) for cancel.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ service_id, action, confirm }) => {
      if (action === 'cancel' && confirm !== true) {
        return CONFIRM_REQUIRED('cancelling ends the service and deletes its data after the paid period');
      }
      return run((token) => client.setServiceCancellation(service_id, action === 'cancel', token));
    },
  );

  server.registerTool(
    'vaultscope_reinstall_service',
    {
      title: 'Reinstall a Server OS',
      description:
        'Wipe a VPS or dedicated server and reinstall it with a fresh operating system. All data on its disks is lost. Not for OCD apps or storage. Needs services:manage.',
      inputSchema: {
        service_id: uuidField('service_id'),
        os: z.enum(REINSTALL_IMAGES).describe('Operating system image.'),
        confirm: z.boolean().optional().describe('Must be true: reinstalling erases all data.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ service_id, os, confirm }) => {
      if (confirm !== true) return CONFIRM_REQUIRED('reinstalling erases every file on the server');
      return run((token) => client.reinstallService(service_id, os, token));
    },
  );

  // ── 4. OCD ────────────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_my_ocd_instances',
    {
      title: 'List My OCD Instances',
      description: "List the account's OCD container instances with status, hostname and app template. Needs services:read.",
      inputSchema: {},
      annotations: RO,
    },
    async () =>
      run(async (token) => {
        const ocd = (await client.listMyServices(token)).filter(isOcdService);
        return {
          count: ocd.length,
          instances: ocd.map((s) => ({
            id: s.id,
            name: s.name,
            status: s.status,
            hostname: s.hostname,
            ocd_template_slug: s.ocd_template_slug ?? null,
            created_at: s.created_at,
          })),
        };
      }),
  );

  server.registerTool(
    'vaultscope_manage_ocd_power',
    {
      title: 'Manage OCD Container Power',
      description:
        'Send start, stop or restart to an OCD container. Kept for compatibility; vaultscope_service_power works for every service type. Needs services:power.',
      inputSchema: {
        service_id: uuidField('service_id').describe('Customer service UUID.'),
        action: z.enum(['start', 'stop', 'restart']).describe('Power signal to send.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ service_id, action }) => run((token) => client.triggerServicePower(service_id, action, token)),
  );

  server.registerTool(
    'vaultscope_get_ocd_logs',
    {
      title: 'Get OCD Container Logs',
      description:
        'Fetch recent stdout/stderr of a running OCD container to diagnose crashes or misconfiguration. Needs ocd:read.',
      inputSchema: {
        service_id: uuidField('service_id'),
        tail: z.number().int().min(10).max(2000).optional().describe('Return only the last N lines (default 200).'),
      },
      annotations: RO,
    },
    async ({ service_id, tail }) =>
      run(async (token) => {
        const res = await client.getOcdLogs(service_id, token);
        const raw = typeof res.logs === 'string' ? res.logs : typeof res.output === 'string' ? res.output : null;
        if (raw === null) return res;
        const lines = raw.split('\n');
        const n = tail ?? 200;
        return {
          ...res,
          logs: lines.slice(-n).join('\n'),
          lines_returned: Math.min(n, lines.length),
          lines_total: lines.length,
        };
      }),
  );

  server.registerTool(
    'vaultscope_update_ocd_env',
    {
      title: 'Update OCD Environment Variables',
      description:
        'Save the environment variables of a running OCD instance (at most 64; reserved platform names are rejected). Send the complete set you want stored. Changes take effect after a restart: call vaultscope_service_power with action restart afterwards. Needs confirm: true and ocd:manage.',
      inputSchema: {
        service_id: uuidField('service_id'),
        env: z
          .record(z.string().regex(ENV_KEY_REGEX, 'invalid variable name'), z.string().max(4096))
          .describe('Complete map of variable name to value.'),
        confirm: z.boolean().optional().describe('Must be true: this changes the app configuration.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ service_id, env, confirm }) => {
      if (confirm !== true) return CONFIRM_REQUIRED('updating environment variables changes the app configuration');
      if (Object.keys(env).length > 64) return jsonTextResult({ error: 'At most 64 environment variables per container' }, true);
      const redacted = Object.entries(env).filter(([, v]) => typeof v === 'string' && v.startsWith('[redacted')).map(([k]) => k);
      if (redacted.length > 0) {
        // Saving a redacted placeholder would overwrite the real secret.
        return jsonTextResult(
          {
            error: `These values are redaction placeholders, not real values: ${redacted.join(', ')}. Ask the user for the real values, or use a key with ocd:manage, which can read them.`,
          },
          true,
        );
      }
      return run((token) => client.updateOcdEnv(service_id, env, token));
    },
  );

  server.registerTool(
    'vaultscope_list_ocd_groups',
    {
      title: 'List OCD Project Groups',
      description: 'List OCD groups (projects that bundle several app instances, e.g. app + database). Needs ocd:read.',
      inputSchema: {},
      annotations: RO,
    },
    async () => run((token) => client.listOcdGroups(token)),
  );

  server.registerTool(
    'vaultscope_list_ocd_nodes',
    {
      title: 'List My Own OCD Nodes',
      description:
        'List Linux servers the customer connected to OCD ("bring your own server") with verification status. Use a node id as target_node_id when ordering. Needs ocd:read.',
      inputSchema: {},
      annotations: RO,
    },
    async () => run((token) => client.listOcdNodes(token)),
  );

  server.registerTool(
    'vaultscope_list_my_domains',
    {
      title: 'List OCD Domains & Quota',
      description:
        'List *.vaultscope.dev subdomains and custom domains with verification/TLS status and remaining domain quota. Needs ocd:read.',
      inputSchema: { service_id: uuidField('service_id').optional().describe('Only domains of this service.') },
      annotations: RO,
    },
    async ({ service_id }) =>
      run(async (token) => {
        const data = await client.listMyOcdDomains(token);
        if (service_id && Array.isArray(data.domains)) {
          return { ...data, domains: (data.domains as Json[]).filter((d) => d.service_id === service_id) };
        }
        return data;
      }),
  );

  server.registerTool(
    'vaultscope_add_ocd_domain',
    {
      title: 'Add a Domain to an OCD App',
      description:
        'Attach a *.vaultscope.dev subdomain (domain_type vaultscope_subdomain, domain = prefix like "my-app") or a custom domain (domain_type custom_domain, full FQDN). Custom domains return the DNS records to create; then call vaultscope_verify_ocd_domain. Needs ocd:manage.',
      inputSchema: {
        service_id: uuidField('service_id'),
        domain_type: z.enum(['vaultscope_subdomain', 'custom_domain']),
        domain: z.string().min(1).max(253).describe('Subdomain prefix or full custom FQDN.'),
        target_port: z.number().int().min(1).max(65535).optional().describe('Container port to route to (default: app port).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (args) => run((token) => client.addOcdDomain(token, args)),
  );

  server.registerTool(
    'vaultscope_verify_ocd_domain',
    {
      title: 'Verify a Custom Domain',
      description:
        'Check DNS for a pending custom domain and activate it with TLS once the records resolve. Optionally make it the service hostname. Needs ocd:manage.',
      inputSchema: {
        domain_id: uuidField('domain_id'),
        set_as_primary_hostname: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ domain_id, set_as_primary_hostname }) =>
      run((token) => client.verifyOcdDomain(domain_id, token, set_as_primary_hostname ?? false)),
  );

  // ── 5. Orders ─────────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_order_ocd_app',
    {
      title: 'Order an OCD App',
      description:
        'Order an OCD container app on a tier. Free/trial orders provision immediately and return service_id. Paid orders return checkout_url for the user to pay in the browser; this tool never charges a card. Needs orders:ocd or orders:create.',
      inputSchema: {
        app_slug: z.string().trim().toLowerCase().regex(SLUG_REGEX).describe('App template slug from vaultscope_search_ocd_apps.'),
        tier: z.enum(['starter', 'standard', 'pro']).describe('OCD tier; check with vaultscope_check_tier_compatibility.'),
        env: z
          .record(z.string().regex(ENV_KEY_REGEX), z.string().max(4096))
          .optional()
          .describe('Environment variables for the app (the template’s required variables).'),
        hostname: z.string().max(63).optional().describe('Optional instance name.'),
        group_id: uuidField('group_id').optional().describe('Add to an existing OCD group.'),
        target_node_id: uuidField('target_node_id')
          .optional()
          .describe('Deploy on the customer’s own node instead of managed infrastructure.'),
        promo_code: z.string().max(64).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) =>
      run(async (token) => {
        const catalog = await client.listCatalog();
        const target = OCD_TIER_TARGETS[args.tier as OcdTierKey];
        const product = catalog.find(
          (p) => String(p.category ?? '').toLowerCase() === 'odp' && String(p.target ?? '') === target,
        );
        if (!product) {
          throw new VaultScopeApiError(404, `No orderable OCD product for tier '${args.tier}' (target ${target})`);
        }
        const res = await client.placeOrder(token, {
          product_id: String(product.id),
          hostname: args.hostname,
          billing_cycle: String(product.billing_cycle ?? 'monthly'),
          promo_code: args.promo_code,
          config: {
            app_slug: args.app_slug,
            env: args.env ?? {},
            ocd_group_id: args.group_id,
            ocd_target_node_id: args.target_node_id,
          },
        });
        return {
          ...res,
          product: { id: product.id, name: product.name },
          next_step: 'Provisioning started. Check progress with vaultscope_get_service using service_id.',
        };
      }),
  );

  server.registerTool(
    'vaultscope_order_product',
    {
      title: 'Order Any Product',
      description:
        'Order any catalog product by product_id (dedicated servers, SFTP storage, OCD). For configurable dedicated servers pass billing_cycle and config_options from vaultscope_get_dedicated_options. Paid orders return checkout_url; free/trial orders provision immediately. Needs orders:create (or orders:ocd for OCD products).',
      inputSchema: {
        product_id: uuidField('product_id'),
        hostname: z.string().max(253).optional(),
        billing_cycle: z.string().max(20).optional().describe('e.g. "monthly", "quarterly", "annually".'),
        config_options: z.record(z.string().max(80), z.number().int().min(0)).optional().describe('Option id → choice id.'),
        config: z.record(z.string().max(80), z.unknown()).optional().describe('Product-specific fields.'),
        promo_code: z.string().max(64).optional(),
        order_notes: z.string().max(2000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args) => run((token) => client.placeOrder(token, args as Json)),
  );

  server.registerTool(
    'vaultscope_check_coupon',
    {
      title: 'Check a Discount Code',
      description:
        'Check a discount code for a product before ordering and show the price with it: discount, total net/gross, and how long the discount lasts (first payment, first N payments, or every payment). Reserves nothing; pass the same code as promo_code when ordering. Needs orders:create or orders:ocd.',
      inputSchema: {
        product_id: uuidField('product_id'),
        promo_code: z.string().min(1).max(64),
        billing_cycle: z.string().max(20).optional(),
        config_options: z.record(z.string().max(80), z.number().int().min(0)).optional(),
      },
      annotations: RO,
    },
    async (args) => run((token) => client.checkCoupon(token, args as Json)),
  );

  // ── 6. Billing ────────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_list_invoices',
    {
      title: 'List Invoices',
      description: 'List invoices with number, status (paid, unpaid, overdue), totals and due dates. Needs billing:read.',
      inputSchema: { status: z.string().max(20).optional().describe('Only invoices with this status.') },
      annotations: RO,
    },
    async ({ status }) =>
      run(async (token) => {
        const invoices = await client.listInvoices(token);
        const filtered = status
          ? invoices.filter((i) => String(i.status ?? '').toLowerCase() === status.toLowerCase())
          : invoices;
        return { count: filtered.length, invoices: filtered };
      }),
  );

  server.registerTool(
    'vaultscope_billing_overview',
    {
      title: 'Billing Overview',
      description: 'Upcoming renewals, monthly spend and outstanding balance. Needs billing:read.',
      inputSchema: {},
      annotations: RO,
    },
    async () => run((token) => client.getBilling(token)),
  );

  // ── 7. Support ────────────────────────────────────────────────────────

  server.registerTool(
    'vaultscope_list_tickets',
    {
      title: 'List Support Tickets',
      description: 'List support tickets with subject, status and last update. Needs tickets:read.',
      inputSchema: { status: z.string().max(30).optional().describe('e.g. "open", "waiting_customer", "closed".') },
      annotations: RO,
    },
    async ({ status }) =>
      run(async (token) => {
        const tickets = await client.listTickets(token);
        const filtered = status
          ? tickets.filter((t) => String(t.status ?? '').toLowerCase() === status.toLowerCase())
          : tickets;
        return { count: filtered.length, tickets: filtered };
      }),
  );

  server.registerTool(
    'vaultscope_get_ticket',
    {
      title: 'Read a Support Ticket',
      description: 'Read a ticket with its full message thread. Needs tickets:read.',
      inputSchema: { ticket_id: uuidField('ticket_id') },
      annotations: RO,
    },
    async ({ ticket_id }) => run((token) => client.getTicket(ticket_id, token)),
  );

  server.registerTool(
    'vaultscope_create_ticket',
    {
      title: 'Open a Support Ticket',
      description:
        'Open a support ticket. Include what happened, since when, the affected service and what was already tried. Needs tickets:write.',
      inputSchema: {
        subject: z.string().min(3).max(200),
        content: z.string().min(10).max(20000),
        priority: z
          .enum(['low', 'normal', 'high', 'critical'])
          .optional()
          .describe('Default normal; critical = production outage.'),
        related_service_id: uuidField('related_service_id').optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ subject, content, priority, related_service_id }) =>
      run((token) =>
        client.createTicket(token, {
          subject,
          content,
          priority: priority ?? 'normal',
          category: 'support',
          related_service_id,
        }),
      ),
  );

  server.registerTool(
    'vaultscope_reply_ticket',
    {
      title: 'Reply to a Support Ticket',
      description: 'Add a message to an existing ticket. Needs tickets:write.',
      inputSchema: {
        ticket_id: uuidField('ticket_id'),
        content: z.string().min(1).max(20000),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ ticket_id, content }) => run((token) => client.replyTicket(ticket_id, content, token)),
  );

  // ── 8. Resources ──────────────────────────────────────────────────────

  server.registerResource(
    'catalog-products',
    'vaultscope://catalog/products',
    {
      title: 'VaultScope Product Catalog',
      description: 'Live product catalog including OCD tiers, dedicated servers, and SFTP storage.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const products = await client.listCatalog();
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(products, null, 2) }] };
    },
  );

  server.registerResource(
    'ocd-templates',
    'vaultscope://ocd/templates',
    {
      title: 'VaultScope OCD Application Templates',
      description: 'Live catalog of open-source blueprints and verified Pelican runtimes with tier verification.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const apps = await client.listOcdApps();
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(apps, null, 2) }] };
    },
  );

  server.registerResource(
    'platform-overview',
    'vaultscope://docs/overview',
    {
      title: 'VaultScope Platform Overview',
      description: 'Platform overview, tier pricing, domain architecture, MCP permissions and licensing rules.',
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
              mcp: getPlatformDocumentation('mcp'),
            },
            null,
            2,
          ),
        },
      ],
    }),
  );

  server.registerResource(
    'account-services',
    'vaultscope://account/services',
    {
      title: 'My Services',
      description: 'The authenticated account’s services (API key with services:read).',
      mimeType: 'application/json',
    },
    async (uri) => {
      const token = getBearerToken()?.trim();
      let text: string;
      if (!token) {
        text = JSON.stringify({ error: 'Authentication required' });
      } else {
        try {
          const services = await client.listMyServices(token);
          text = JSON.stringify(services.map((s) => pick(s, SERVICE_FIELDS)), null, 2);
        } catch (err) {
          text = JSON.stringify({ error: err instanceof Error ? err.message : 'failed' });
        }
      }
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
    },
  );

  // ── 9. Prompts ────────────────────────────────────────────────────────

  server.registerPrompt(
    'recommend-ocd-stack',
    {
      title: 'Recommend a VaultScope OCD Deployment Stack',
      description: 'Pick the right OCD tier and templates for a workload, then optionally order it.',
      argsSchema: {
        workload: z.string().max(500).describe('Workload description (e.g. "PostgreSQL + Forgejo", "Ghost blog").'),
      },
    },
    ({ workload }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Help me deploy "${workload}" on VaultScope OCD. Use vaultscope_search_ocd_apps and vaultscope_check_tier_compatibility to find matching templates, managed availability, licensing and the minimum tier. Summarise the recommended tier with price and the required environment variables. If I confirm and the API key allows it (check vaultscope_whoami), order with vaultscope_order_ocd_app and give me the checkout link or the new service id.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'troubleshoot-service',
    {
      title: 'Troubleshoot a Service',
      description: 'Diagnose a service that is down or misbehaving, and draft a support ticket if needed.',
      argsSchema: {
        service: z.string().max(200).describe('Service name, hostname or id.'),
        symptom: z.string().max(1000).describe('What is wrong (e.g. "site returns 502 since 10:00").'),
      },
    },
    ({ service, symptom }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `My VaultScope service "${service}" has a problem: ${symptom}. Find it with vaultscope_list_services, read its state with vaultscope_get_service, and for OCD apps read vaultscope_get_ocd_logs and check vaultscope_list_my_domains. Explain the likely cause. Suggest a restart only if the evidence supports it, and ask me before any power action. If it looks like a platform issue, draft a support ticket (what happened, since when, what was tried) and ask before sending it with vaultscope_create_ticket.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'monthly-cost-review',
    {
      title: 'Review Monthly Costs',
      description: 'Summarise spend, renewals and unpaid invoices, and point out services that look unused.',
    },
    () => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: 'Review my VaultScope costs: use vaultscope_billing_overview, vaultscope_list_invoices and vaultscope_list_services. Give total monthly spend by service, upcoming renewals in the next 30 days, unpaid or overdue invoices, and services that are stopped or look unused. Do not cancel anything; list candidates and ask me.',
          },
        },
      ],
    }),
  );

  return server;
}
