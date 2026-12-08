import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';
import { MCP_GATEWAY_HEADER, VaultScopeApiClient } from './client.js';
import { createVaultScopeMcpServer, TOOL_NAMES } from './server.js';

const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
const SECRET = '0123456789abcdef0123456789abcdef';

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: unknown;
}

function mockFetch(seen: Seen[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ method: init?.method ?? 'GET', path: url.pathname + url.search, headers, body });
    const json = (status: number, payload: unknown) =>
      new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

    switch (`${init?.method} ${url.pathname}`) {
      case 'GET /api/storefront/catalog':
        return json(200, [
          { id: '22222222-2222-4222-8222-222222222222', name: 'OCD Starter', category: 'odp', target: 'ocd-starter', price: 2.49, billing_cycle: 'monthly' },
        ]);
      case 'POST /api/storefront/orders':
        return json(402, {
          status: 'payment_required',
          error: 'Payment required',
          checkout_url: 'https://vaultscope.de/dashboard/checkout/abc',
          amount_gross: '2.96',
        });
      case 'GET /api/storefront/api-keys/self':
        return json(200, { auth_type: 'api_key', permissions: ['orders:ocd'], channels: ['mcp'] });
      case `GET /api/storefront/services/${SERVICE_ID}`:
        return json(200, { id: SERVICE_ID, name: 'srv', status: 'active', root_password: 'hunter2' });
      case `POST /api/storefront/services/${SERVICE_ID}/stop`:
        return json(200, { ok: true });
      case `POST /api/storefront/services/${SERVICE_ID}/reinstall`:
        return json(200, { ok: true, job_id: 'j1' });
      case 'POST /api/storefront/dedicated/products/22222222-2222-4222-8222-222222222222/quote':
        return json(200, { total_recurring: '99.00' });
      case 'POST /api/storefront/tickets':
        return json(403, { error: 'This API key does not have the permission required for this request.' });
      default:
        return json(404, { error: 'Not found' });
    }
  }) as typeof fetch;
}

async function connect(seen: Seen[], token?: string, gatewaySecret?: string) {
  const api = new VaultScopeApiClient({ baseUrl: 'http://api.test/api', fetchImpl: mockFetch(seen), gatewaySecret });
  const server = createVaultScopeMcpServer({ client: api, getBearerToken: () => token });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

function parse(res: unknown): { data: Record<string, unknown>; isError: boolean } {
  const r = res as { content: Array<{ text: string }>; isError?: boolean };
  return { data: JSON.parse(r.content[0].text), isError: Boolean(r.isError) };
}

describe('expanded MCP tools', () => {
  it('registers every documented tool', async () => {
    const client = await connect([]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(tools.length).toBeGreaterThanOrEqual(28);
  });

  it('sends the gateway header only with a token and a configured secret', async () => {
    const seen: Seen[] = [];
    const client = await connect(seen, 'vs_live_x', SECRET);
    await client.callTool({ name: 'vaultscope_whoami', arguments: {} });
    await client.callTool({ name: 'vaultscope_list_products', arguments: {} });
    const who = seen.find((s) => s.path.endsWith('/api-keys/self'))!;
    expect(who.headers[MCP_GATEWAY_HEADER]).toBe(SECRET);
    expect(who.headers.Authorization).toBe('Bearer vs_live_x');
    const pub = seen.find((s) => s.path.endsWith('/catalog'))!;
    expect(pub.headers[MCP_GATEWAY_HEADER]).toBeUndefined();

    const seen2: Seen[] = [];
    const noSecret = await connect(seen2, 'vs_live_x');
    await noSecret.callTool({ name: 'vaultscope_whoami', arguments: {} });
    expect(seen2[0].headers[MCP_GATEWAY_HEADER]).toBeUndefined();
  });

  it('returns a checkout link (not an error) for paid orders', async () => {
    const seen: Seen[] = [];
    const client = await connect(seen, 'vs_live_x');
    const res = parse(await client.callTool({ name: 'vaultscope_order_ocd_app', arguments: { app_slug: 'postgres', tier: 'starter', env: { POSTGRES_PASSWORD: 'x' } } }));
    expect(res.isError).toBe(false);
    expect(res.data.checkout_url).toBe('https://vaultscope.de/dashboard/checkout/abc');
    const order = seen.find((s) => s.path === '/api/storefront/orders')!;
    expect(order.body).toMatchObject({
      product_id: '22222222-2222-4222-8222-222222222222',
      config: { app_slug: 'postgres', env: { POSTGRES_PASSWORD: 'x' } },
    });
  });

  it('requires confirmation for destructive actions', async () => {
    const seen: Seen[] = [];
    const client = await connect(seen, 'vs_live_x');
    const blocked = parse(await client.callTool({ name: 'vaultscope_service_power', arguments: { service_id: SERVICE_ID, action: 'stop' } }));
    expect(blocked.isError).toBe(true);
    expect(seen).toHaveLength(0);
    const ok = parse(await client.callTool({ name: 'vaultscope_service_power', arguments: { service_id: SERVICE_ID, action: 'stop', confirm: true } }));
    expect(ok.isError).toBe(false);
    expect(seen[0].path).toBe(`/api/storefront/services/${SERVICE_ID}/stop`);

    const env = parse(await client.callTool({ name: 'vaultscope_update_ocd_env', arguments: { service_id: SERVICE_ID, env: { A: '1' } } }));
    expect(env.isError).toBe(true);
    expect(seen).toHaveLength(1);

    // Redaction placeholders are never written back over real secrets.
    const placeholder = parse(
      await client.callTool({
        name: 'vaultscope_update_ocd_env',
        arguments: { service_id: SERVICE_ID, env: { DB_PASSWORD: '[redacted]' }, confirm: true },
      }),
    );
    expect(placeholder.isError).toBe(true);
    expect(seen).toHaveLength(1);

    const reinstall = parse(await client.callTool({ name: 'vaultscope_reinstall_service', arguments: { service_id: SERVICE_ID, os: 'debian-12' } }));
    expect(reinstall.isError).toBe(true);
    expect(seen).toHaveLength(1);
    const reinstalled = parse(
      await client.callTool({ name: 'vaultscope_reinstall_service', arguments: { service_id: SERVICE_ID, os: 'debian-12', confirm: true } }),
    );
    expect(reinstalled.isError).toBe(false);
    expect(seen[1]).toMatchObject({ path: `/api/storefront/services/${SERVICE_ID}/reinstall`, body: { os: 'debian-12' } });
  });

  it('prices dedicated configurations with the caller key', async () => {
    const seen: Seen[] = [];
    const client = await connect(seen, 'vs_live_x');
    const res = parse(
      await client.callTool({
        name: 'vaultscope_quote_dedicated',
        arguments: { product_id: '22222222-2222-4222-8222-222222222222', billing_cycle: 'monthly', config_options: { ram: 2 } },
      }),
    );
    expect(res.isError).toBe(false);
    expect(seen[0]).toMatchObject({
      path: '/api/storefront/dedicated/products/22222222-2222-4222-8222-222222222222/quote',
      body: { billing_cycle: 'monthly', config_options: { ram: 2 } },
    });
  });

  it('strips secrets from service details and explains permission errors', async () => {
    const client = await connect([], 'vs_live_x');
    const svc = parse(await client.callTool({ name: 'vaultscope_get_service', arguments: { service_id: SERVICE_ID } }));
    expect(svc.data.root_password).toBeUndefined();
    expect(svc.data.name).toBe('srv');

    const t = parse(await client.callTool({ name: 'vaultscope_create_ticket', arguments: { subject: 'Help me', content: 'Something is broken here' } }));
    expect(t.isError).toBe(true);
    expect(t.data.status).toBe(403);
    expect(String(t.data.hint)).toContain('vaultscope_whoami');
  });

  it('refuses account tools without a token', async () => {
    const seen: Seen[] = [];
    const client = await connect(seen);
    const res = parse(await client.callTool({ name: 'vaultscope_list_services', arguments: {} }));
    expect(res.isError).toBe(true);
    expect(String(res.data.error)).toContain('API key');
    expect(seen).toHaveLength(0);
  });
});
