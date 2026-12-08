import './instrument.js';
import * as Sentry from '@sentry/node';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VaultScopeApiClient } from './client.js';
import { createVaultScopeMcpServer, TOOL_NAMES } from './server.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB ceiling on incoming JSON-RPC payloads
const MCP_RATE_WINDOW_MS = 60_000;
const MCP_RATE_MAX_REQUESTS = 120;
const MAX_RATE_BUCKETS = 10_000;
const DEFAULT_ALLOWED_ORIGINS = [
  'https://vaultscope.de',
  'https://www.vaultscope.de',
  'https://admin.vaultscope.de',
];

export interface HttpServerConfig {
  port: number;
  apiUrl: string;
  publicMcpUrl: string;
  allowedOrigins?: string[];
  allowedHosts?: string[];
  client?: VaultScopeApiClient;
  /** Shared secret sent to the API so MCP-only API keys are accepted (hosted deployment only). */
  gatewaySecret?: string;
}

function resolveAllowedOrigins(configured?: string[]): Set<string> {
  if (configured && configured.length > 0) {
    return new Set(configured.map((o) => o.trim()).filter(Boolean));
  }
  const rawEnv = process.env.VAULTSCOPE_MCP_ALLOWED_ORIGINS;
  if (rawEnv && rawEnv.trim()) {
    return new Set(rawEnv.split(',').map((o) => o.trim()).filter(Boolean));
  }
  return new Set(DEFAULT_ALLOWED_ORIGINS);
}

function resolveAllowedHosts(publicMcpUrl: string, configured?: string[]): Set<string> {
  const hosts = new Set<string>(['localhost', '127.0.0.1', '[::1]']);
  try {
    const parsed = new URL(publicMcpUrl);
    if (parsed.hostname) hosts.add(parsed.hostname.toLowerCase());
    if (parsed.host) hosts.add(parsed.host.toLowerCase());
  } catch {
    // Ignore unparseable URL
  }
  const sources = configured?.length
    ? configured
    : (process.env.VAULTSCOPE_MCP_ALLOWED_HOSTS || '').split(',');
  for (const h of sources) {
    const clean = h.trim().toLowerCase();
    if (clean) hosts.add(clean);
  }
  return hosts;
}

function isAllowedHostHeader(hostHeader: string | undefined, allowedHosts: Set<string>): boolean {
  if (!hostHeader) return false;
  const raw = hostHeader.trim().toLowerCase();
  if (!raw) return false;
  if (allowedHosts.has(raw)) return true;

  // Strip optional port suffix for loopback/host comparison (e.g. 127.0.0.1:54321 or [::1]:3002)
  let hostname = raw;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx > 0) {
      hostname = raw.slice(0, closeIdx + 1);
    }
  } else {
    const colonIdx = raw.indexOf(':');
    if (colonIdx > 0) {
      hostname = raw.slice(0, colonIdx);
    }
  }
  return allowedHosts.has(hostname);
}

function isTrustedProxyAddress(rawAddr: string | undefined): boolean {
  const addr = String(rawAddr || '').replace(/^::ffff:/i, '').trim();
  if (!addr) return false;
  if (addr === '127.0.0.1' || addr === '::1') return true;
  if (addr.startsWith('10.') || addr.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(addr)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(addr)) return true;
  return false;
}

function resolveClientIp(req: IncomingMessage): string {
  const remote = String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/i, '').trim();
  if (isTrustedProxyAddress(remote)) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const hops = xff
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isTrustedProxyAddress(hops[i])) {
          return hops[i];
        }
      }
      if (hops.length > 0) return hops[0];
    }
  }
  return remote;
}

function setSecurityAndCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  allowedOrigins: Set<string>,
) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Vary', 'Origin');

  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, Mcp-Session-Id');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }
}

function writeJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body, null, 2);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(text);
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const raw = req.headers.authorization;
  if (!raw) return undefined;
  const match = raw.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const rawLen = req.headers['content-length'];
  if (rawLen !== undefined) {
    const parsedLen = Number(rawLen);
    if (!Number.isFinite(parsedLen) || parsedLen > MAX_BODY_BYTES) {
      req.pause();
      throw Object.assign(new Error('Request payload too large'), { statusCode: 413 });
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      req.pause();
      throw Object.assign(new Error('Request payload too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return undefined;
  return JSON.parse(raw);
}

function buildDiscoveryDocument(publicMcpUrl: string) {
  return {
    name: 'vaultscope-mcp',
    version: '1.1.0',
    description:
      'Official VaultScope Streamable HTTP MCP server: catalog, OCD app templates and tier checks, plus account tools for services, OCD apps and domains, ordering with checkout links, billing and support tickets.',
    protocolVersion: '2025-03-26',
    transport: {
      type: 'streamable-http',
      url: publicMcpUrl,
    },
    authentication: {
      publicTools: 'none',
      customerTools:
        'Authorization: Bearer <VaultScope API key> (vs_live_...). Permissions and channels are set per key under Dashboard > API keys.',
    },
    tools: [...TOOL_NAMES],
    documentation: 'https://vaultscope.de/llms.txt',
  };
}

/** Creates the HTTP server exposing VaultScope MCP over Streamable HTTP cleanly. */
export function createHttpMcpServer(config: HttpServerConfig) {
  const client =
    config.client ?? new VaultScopeApiClient({ baseUrl: config.apiUrl, gatewaySecret: config.gatewaySecret });
  const allowedOrigins = resolveAllowedOrigins(config.allowedOrigins);
  const allowedHosts = resolveAllowedHosts(config.publicMcpUrl, config.allowedHosts);
  const rateBuckets = new Map<string, number[]>();

  function consumeMcpQuota(ip: string): boolean {
    const now = Date.now();
    const cutoff = now - MCP_RATE_WINDOW_MS;
    const prev = rateBuckets.get(ip) || [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= MCP_RATE_MAX_REQUESTS) {
      rateBuckets.delete(ip);
      rateBuckets.set(ip, recent);
      return false;
    }
    recent.push(now);
    if (rateBuckets.size >= MAX_RATE_BUCKETS) {
      for (const [k, timestamps] of rateBuckets) {
        if (!timestamps.some((ts) => ts > cutoff)) {
          rateBuckets.delete(k);
        }
      }
      let evictCount = Math.ceil(MAX_RATE_BUCKETS * 0.2);
      while (rateBuckets.size >= MAX_RATE_BUCKETS && evictCount > 0) {
        const oldestKey = rateBuckets.keys().next().value;
        if (!oldestKey) break;
        rateBuckets.delete(oldestKey);
        evictCount--;
      }
    }
    rateBuckets.delete(ip);
    rateBuckets.set(ip, recent);
    return true;
  }

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHostHeader(req.headers.host, allowedHosts)) {
        writeJson(res, 403, { error: 'Forbidden Host header' });
        return;
      }

      setSecurityAndCorsHeaders(req, res, allowedOrigins);

      if (req.method === 'OPTIONS') {
        const reqOrigin = req.headers.origin;
        if (reqOrigin && !allowedOrigins.has(reqOrigin)) {
          writeJson(res, 403, { error: 'Origin not allowed' });
          return;
        }
        res.statusCode = 204;
        res.end();
        return;
      }

      let pathname: string;
      try {
        const reqUrl = new URL(req.url || '/', 'http://localhost');
        pathname = decodeURIComponent(reqUrl.pathname);
      } catch {
        writeJson(res, 400, { error: 'Bad request URL' });
        return;
      }

      if (pathname === '/health' && req.method === 'GET') {
        writeJson(res, 200, { status: 'ok', service: 'vaultscope-mcp' });
        return;
      }

      if (pathname === '/.well-known/mcp.json' && req.method === 'GET') {
        writeJson(res, 200, buildDiscoveryDocument(config.publicMcpUrl));
        return;
      }

      if (pathname === '/mcp' || pathname === '/') {
        const origin = req.headers.origin;
        if (origin && !allowedOrigins.has(origin)) {
          writeJson(res, 403, { error: 'Untrusted Origin blocked by DNS rebinding protection' });
          return;
        }

        if (req.method === 'GET') {
          writeJson(res, 200, buildDiscoveryDocument(config.publicMcpUrl));
          return;
        }

        if (req.method === 'DELETE') {
          res.setHeader('Cache-Control', 'no-store');
          writeJson(res, 200, { ok: true });
          return;
        }

        if (req.method === 'POST') {
          if (!consumeMcpQuota(resolveClientIp(req))) {
            res.setHeader('Retry-After', '60');
            writeJson(res, 429, {
              jsonrpc: '2.0',
              error: { code: -32029, message: 'Too many requests' },
              id: null,
            });
            return;
          }

          res.setHeader('Cache-Control', 'no-store');
          let parsedBody: unknown;
          try {
            parsedBody = await readJsonBody(req);
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
            if (status === 413) {
              res.setHeader('Connection', 'close');
              res.once('finish', () => {
                if (!req.destroyed) req.destroy();
              });
            }
            writeJson(res, status, {
              jsonrpc: '2.0',
              error: { code: -32700, message: status === 413 ? 'Payload too large' : 'Invalid JSON payload' },
              id: null,
            });
            return;
          }

          const bearer = extractBearerToken(req);
          const mcpServer = createVaultScopeMcpServer({
            client,
            getBearerToken: () => bearer,
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });

          res.on('close', () => {
            void transport.close();
            void mcpServer.close();
          });

          try {
            await mcpServer.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
          } catch (err) {
            console.error('[vaultscope-mcp] Request handling error:', err);
            Sentry.captureException(err);
            if (!res.headersSent) {
              writeJson(res, 500, {
                jsonrpc: '2.0',
                error: { code: -32603, message: 'Internal MCP server error' },
                id: null,
              });
            }
          }
          return;
        }
      }

      writeJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('[vaultscope-mcp] Unhandled server error:', err);
      Sentry.captureException(err);
      if (!res.headersSent) {
        writeJson(res, 500, { error: 'Internal server error' });
      }
    }
  });

  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isEntrypoint) {
  const port = Number(process.env.PORT || 3002);
  const apiUrl = process.env.VAULTSCOPE_API_URL || 'https://api.vaultscope.de/api';
  const publicMcpUrl = process.env.VAULTSCOPE_PUBLIC_MCP_URL || 'https://mcp.vaultscope.dev/mcp';
  const gatewaySecret = process.env.VAULTSCOPE_MCP_GATEWAY_SECRET?.trim() || undefined;
  if (gatewaySecret && gatewaySecret.length < 32) {
    console.warn('[vaultscope-mcp] VAULTSCOPE_MCP_GATEWAY_SECRET is shorter than 32 characters and is ignored');
  }
  const server = createHttpMcpServer({ port, apiUrl, publicMcpUrl, gatewaySecret });
  server.listen(port, '0.0.0.0', () => {
    console.log(`[vaultscope-mcp] listening on 0.0.0.0:${port} (api=${apiUrl})`);
  });
}
