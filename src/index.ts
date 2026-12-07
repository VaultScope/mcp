import './instrument.js';
import * as Sentry from '@sentry/node';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { VaultScopeApiClient } from './client.js';
import { createVaultScopeMcpServer } from './server.js';

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB ceiling on incoming JSON-RPC payloads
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
  client?: VaultScopeApiClient;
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
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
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
    version: '1.0.0',
    description:
      'Official VaultScope Streamable HTTP MCP server for catalog products, OCD open-source templates, hardware tier compatibility checks, and authenticated container control.',
    protocolVersion: '2025-03-26',
    transport: {
      type: 'streamable-http',
      url: publicMcpUrl,
    },
    authentication: {
      publicTools: 'none',
      customerTools: 'Bearer JWT via Authorization header (VaultScope Storefront token)',
    },
    tools: [
      'vaultscope_list_products',
      'vaultscope_search_ocd_apps',
      'vaultscope_check_tier_compatibility',
      'vaultscope_get_platform_info',
      'vaultscope_my_ocd_instances',
      'vaultscope_manage_ocd_power',
      'vaultscope_list_my_domains',
    ],
    documentation: 'https://vaultscope.de/llms.txt',
  };
}

/** Creates the HTTP server exposing VaultScope MCP over Streamable HTTP cleanly. */
export function createHttpMcpServer(config: HttpServerConfig) {
  const client = config.client ?? new VaultScopeApiClient({ baseUrl: config.apiUrl });
  const allowedOrigins = resolveAllowedOrigins(config.allowedOrigins);

  return createServer(async (req, res) => {
    try {
      setSecurityAndCorsHeaders(req, res, allowedOrigins);

      if (req.method === 'OPTIONS') {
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

      if (pathname === '/' && req.method === 'GET') {
        writeJson(res, 200, buildDiscoveryDocument(config.publicMcpUrl));
        return;
      }

      if (pathname === '/mcp' || pathname === '/') {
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
          res.setHeader('Cache-Control', 'no-store');
          let parsedBody: unknown;
          try {
            parsedBody = await readJsonBody(req);
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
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
}

const isEntrypoint = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isEntrypoint) {
  const port = Number(process.env.PORT || 3002);
  const apiUrl = process.env.VAULTSCOPE_API_URL || 'http://10.20.10.81:8000/api';
  const publicMcpUrl = process.env.VAULTSCOPE_PUBLIC_MCP_URL || 'https://mcp.vaultscope.dev/mcp';
  const server = createHttpMcpServer({ port, apiUrl, publicMcpUrl });
  server.listen(port, '0.0.0.0', () => {
    console.log(`[vaultscope-mcp] listening on 0.0.0.0:${port} (api=${apiUrl})`);
  });
}
