import { createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHttpMcpServer } from './index.js';

const MOCK_CATALOG = [
  {
    id: 'starter-id',
    name: 'OCD Container Starter',
    category: 'odp',
    target: 'ocd-starter',
    price: 2.49,
    billing_cycle: 'monthly',
    trial_days: 0,
    stock: -1,
    specs: { cpu: '1 vCPU (Shared)', ram: '1 GB RAM (Shared)', disk: '15 GB Enterprise HDD' },
  },
  {
    id: 'pro-id',
    name: 'OCD Container Pro Stack',
    category: 'odp',
    target: 'ocd-pro',
    price: 9.99,
    billing_cycle: 'monthly',
    trial_days: 0,
    stock: -1,
    specs: { cpu: '4 vCPU (Shared)', ram: '8 GB RAM (Shared)', disk: '100 GB Enterprise HDD' },
  },
];

const MOCK_APPS = [
  {
    id: 'app-deck',
    slug: 'nodvard-deck',
    name: 'Nodvard Deck',
    category: 'Project Management',
    description: 'Project board for Pelican.',
    image_repo: 'ghcr.io/nodvard/deck-pelican',
    default_tag: 'test',
    default_port: 8000,
    spdx_license: 'PolyForm-Noncommercial-1.0.0',
    license_tier: 'licensed_commercial',
    source_code_url: 'https://nodvard.de',
    allow_managed_commercial: true,
    allow_byo_vps: true,
    min_cpu_cores: 1,
    min_ram_mb: 1024,
    min_disk_gb: 10,
    compose_template: { pelican_egg_id: 32, tier_verification: { verified_min_tier: 'starter' } },
  },
  {
    id: 'app-pg',
    slug: 'postgres',
    name: 'PostgreSQL',
    category: 'Relational Database',
    description: 'ACID relational database.',
    image_repo: 'ghcr.io/parkervcp/yolks',
    default_tag: 'postgres_16',
    default_port: 5432,
    spdx_license: 'PostgreSQL',
    license_tier: 'osi_permissive',
    source_code_url: 'https://github.com/postgres/postgres',
    allow_managed_commercial: true,
    allow_byo_vps: true,
    min_cpu_cores: 1,
    min_ram_mb: 1024,
    min_disk_gb: 20,
    compose_template: { pelican_egg_id: 17, tier_verification: { verified_min_tier: 'standard' } },
  },
];

describe('VaultScope MCP Streamable HTTP Server', () => {
  let mockApiServer: Server;
  let mcpServer: Server;
  let mcpBaseUrl: string;
  let lastSeenAuth: string | undefined;
  let lastPowerCall: string | undefined;

  beforeAll(async () => {
    mockApiServer = createServer((req, res) => {
      lastSeenAuth = req.headers.authorization;
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/api/storefront/catalog') {
        res.end(JSON.stringify(MOCK_CATALOG));
        return;
      }
      if (url.pathname === '/api/storefront/ocd/apps') {
        res.end(JSON.stringify(MOCK_APPS));
        return;
      }
      if (url.pathname === '/api/storefront/ocd/apps/postgres') {
        res.end(JSON.stringify(MOCK_APPS[1]));
        return;
      }
      if (url.pathname === '/api/storefront/services') {
        if (!req.headers.authorization) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        res.end(
          JSON.stringify([
            {
              id: '11111111-1111-4111-8111-111111111111',
              name: 'OCD Container Standard (postgres)',
              status: 'running',
              hostname: 'pg.vaultscope.dev',
              ocd_template_slug: 'postgres',
              created_at: '2026-12-04T00:00:00Z',
            },
          ]),
        );
        return;
      }
      if (url.pathname === '/api/storefront/services/11111111-1111-4111-8111-111111111111/restart') {
        lastPowerCall = url.pathname;
        res.end(JSON.stringify({ ok: true, action: 'restart', status: 'executed' }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve) => mockApiServer.listen(0, '127.0.0.1', resolve));
    const apiPort = (mockApiServer.address() as AddressInfo).port;

    mcpServer = createHttpMcpServer({
      port: 0,
      apiUrl: `http://127.0.0.1:${apiPort}/api`,
      publicMcpUrl: 'https://mcp.vaultscope.dev/mcp',
    });
    await new Promise<void>((resolve) => mcpServer.listen(0, '127.0.0.1', resolve));
    const mcpPort = (mcpServer.address() as AddressInfo).port;
    mcpBaseUrl = `http://127.0.0.1:${mcpPort}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    await new Promise<void>((resolve) => mockApiServer.close(() => resolve()));
  });

  async function rpc(method: string, params: Record<string, unknown> = {}, bearer?: string) {
    const res = await fetch(`${mcpBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
  }

  it('serves health and .well-known discovery metadata', async () => {
    const health = await fetch(`${mcpBaseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ status: 'ok', service: 'vaultscope-mcp' });

    const wellKnown = await fetch(`${mcpBaseUrl}/.well-known/mcp.json`);
    expect(wellKnown.status).toBe(200);
    const meta = (await wellKnown.json()) as { transport: { url: string }; tools: string[] };
    expect(meta.transport.url).toBe('https://mcp.vaultscope.dev/mcp');
    expect(meta.tools).toContain('vaultscope_search_ocd_apps');
  });

  it('handles initialize, tools/list, and public tools cleanly', async () => {
    const init = await rpc('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'vitest-client', version: '1.0.0' },
    });
    expect((init.result?.serverInfo as { name: string })?.name).toBe('vaultscope-mcp');

    const listed = await rpc('tools/list');
    const names = ((listed.result?.tools as Array<{ name: string }>) || []).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'vaultscope_list_products',
        'vaultscope_search_ocd_apps',
        'vaultscope_check_tier_compatibility',
        'vaultscope_get_platform_info',
        'vaultscope_my_ocd_instances',
        'vaultscope_manage_ocd_power',
        'vaultscope_list_my_domains',
      ]),
    );

    const searchRes = await rpc('tools/call', {
      name: 'vaultscope_search_ocd_apps',
      arguments: { min_tier: 'standard' },
    });
    const text = ((searchRes.result?.content as Array<{ text: string }>) || [])[0]?.text || '';
    const parsed = JSON.parse(text) as { apps: Array<{ slug: string }> };
    expect(parsed.apps.map((a) => a.slug)).toEqual(['postgres']);

    const compatRes = await rpc('tools/call', {
      name: 'vaultscope_check_tier_compatibility',
      arguments: { slug: 'postgres', tier: 'starter' },
    });
    const compatText = ((compatRes.result?.content as Array<{ text: string }>) || [])[0]?.text || '';
    const compat = JSON.parse(compatText) as {
      verifiedMinTier: string;
      compatibleOnRequestedTier: boolean;
    };
    expect(compat.verifiedMinTier).toBe('standard');
    expect(compat.compatibleOnRequestedTier).toBe(false);
  });

  it('rejects unauthenticated customer tools and forwards Bearer JWT when present', async () => {
    const unauth = await rpc('tools/call', {
      name: 'vaultscope_my_ocd_instances',
      arguments: {},
    });
    expect(unauth.result?.isError).toBe(true);

    const authed = await rpc(
      'tools/call',
      {
        name: 'vaultscope_manage_ocd_power',
        arguments: {
          service_id: '11111111-1111-4111-8111-111111111111',
          action: 'restart',
        },
      },
      'test.jwt.token',
    );
    expect(authed.result?.isError).toBe(false);
    expect(lastSeenAuth).toBe('Bearer test.jwt.token');
    expect(lastPowerCall).toBe('/api/storefront/services/11111111-1111-4111-8111-111111111111/restart');
  });

  it('enforces restrictive CORS allowlist, security headers, and safe URL error handling', async () => {
    const allowedRes = await fetch(`${mcpBaseUrl}/health`, {
      headers: { Origin: 'https://vaultscope.de' },
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.headers.get('access-control-allow-origin')).toBe('https://vaultscope.de');
    expect(allowedRes.headers.get('x-frame-options')).toBe('DENY');
    expect(allowedRes.headers.get('x-content-type-options')).toBe('nosniff');

    const deniedRes = await fetch(`${mcpBaseUrl}/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    expect(deniedRes.status).toBe(200);
    expect(deniedRes.headers.get('access-control-allow-origin')).toBeNull();

    // Untrusted Origin on /mcp must be rejected with 403 (DNS rebinding protection)
    const rebindOriginRes = await fetch(`${mcpBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(rebindOriginRes.status).toBe(403);

    // Untrusted Host header must be rejected with 403 (use node:http since Fetch strips Host header)
    const rebindHostStatus = await new Promise<number>((resolve, reject) => {
      const target = new URL(mcpBaseUrl);
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: '/mcp',
          method: 'GET',
          headers: { Host: 'evil.example' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(rebindHostStatus).toBe(403);

    // Trusted Origin succeeds on /mcp
    const trustedOriginRes = await fetch(`${mcpBaseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Origin: 'https://vaultscope.de',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(trustedOriginRes.status).toBe(200);
    expect(trustedOriginRes.headers.get('access-control-allow-origin')).toBe('https://vaultscope.de');

    // Path traversal slug must be rejected before hitting upstream API
    const traversalRes = await rpc('tools/call', {
      name: 'vaultscope_check_tier_compatibility',
      arguments: { slug: '..' },
    });
    expect(traversalRes.result?.isError).toBe(true);

    const badUrlRes = await fetch(`${mcpBaseUrl}/%E0%A4%A`);
    expect(badUrlRes.status).toBe(400);

    // Oversized Content-Length receives 413 JSON-RPC response before socket teardown
    const oversizedStatus = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const target = new URL(mcpBaseUrl);
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: '/mcp',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': '1048577',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(Buffer.from(c)));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    expect(oversizedStatus.status).toBe(413);
    expect(oversizedStatus.body).toContain('Payload too large');
  });

  it('aborts upstream fetch when declared Content-Length exceeds response cap', async () => {
    const { VaultScopeApiClient } = await import('./client.js');
    let aborted = false;
    const mockFetch: typeof fetch = (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return Promise.resolve(
        new Response('ok', {
          status: 200,
          headers: { 'content-length': String(3 * 1024 * 1024) },
        }),
      );
    };
    const testClient = new VaultScopeApiClient({
      baseUrl: 'https://api.vaultscope.de/api',
      fetchImpl: mockFetch,
    });
    await expect(testClient.listCatalog()).rejects.toThrow(/exceeded size limit/i);
    expect(aborted).toBe(true);
  });
});
