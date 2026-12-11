import type { ApiOcdAppTemplate } from './tiers.js';

export interface VaultScopeApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * Shared secret proving requests were relayed by the hosted VaultScope MCP server.
   * The API uses it to enforce API keys restricted to the `mcp` channel.
   * Only set this on VaultScope's own deployment.
   */
  gatewaySecret?: string;
}

export class VaultScopeApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VaultScopeApiError';
  }
}

export const MCP_GATEWAY_HEADER = 'X-VaultScope-MCP-Gateway';

const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PUBLIC_CACHE_TTL_MS = 30_000;
const MAX_UPSTREAM_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB ceiling

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
type Json = Record<string, unknown>;

interface CachedEntry<T> {
  value?: T;
  expiresAt: number;
  inflight?: Promise<T>;
}

function uuid(raw: string, field: string): string {
  const clean = raw.trim();
  if (!UUID_REGEX.test(clean)) {
    throw new VaultScopeApiError(400, `Invalid ${field} UUID format`);
  }
  return encodeURIComponent(clean);
}

export class VaultScopeApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly gatewaySecret?: string;
  private catalogCache: CachedEntry<Array<Json>> = { expiresAt: 0 };
  private ocdAppsCache: CachedEntry<ApiOcdAppTemplate[]> = { expiresAt: 0 };

  constructor(options: VaultScopeApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const secret = options.gatewaySecret?.trim();
    this.gatewaySecret = secret && secret.length >= 32 ? secret : undefined;
  }

  private async request<T>(method: Method, path: string, bearerToken?: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
      if (this.gatewaySecret) headers[MCP_GATEWAY_HEADER] = this.gatewaySecret;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const contentLengthHeader = response.headers?.get?.('content-length');
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > MAX_UPSTREAM_RESPONSE_BYTES) {
          controller.abort();
          throw new VaultScopeApiError(502, 'Upstream API response exceeded size limit');
        }
      }

      const rawText = await response.text();
      if (Buffer.byteLength(rawText, 'utf8') > MAX_UPSTREAM_RESPONSE_BYTES) {
        throw new VaultScopeApiError(502, 'Upstream API response exceeded size limit');
      }
      if (!response.ok) {
        let message = `VaultScope API HTTP ${response.status}`;
        let parsed: Json | undefined;
        try {
          parsed = JSON.parse(rawText) as Json;
          message = String(parsed.error || parsed.message || message);
        } catch {
          if (rawText.trim()) message = `${message}: ${rawText.trim().slice(0, 200)}`;
        }
        throw new VaultScopeApiError(response.status, message, parsed);
      }

      return rawText ? (JSON.parse(rawText) as T) : ({} as T);
    } finally {
      clearTimeout(timer);
    }
  }

  private async getCached<T>(cache: CachedEntry<T>, fetcher: () => Promise<T>): Promise<T> {
    const now = Date.now();
    if (cache.value !== undefined && now < cache.expiresAt) {
      return cache.value;
    }
    if (cache.inflight) {
      return cache.inflight;
    }
    const promise = fetcher()
      .then((res) => {
        cache.value = res;
        cache.expiresAt = Date.now() + PUBLIC_CACHE_TTL_MS;
        return res;
      })
      .finally(() => {
        cache.inflight = undefined;
      });
    cache.inflight = promise;
    return promise;
  }

  // ── Public catalog ─────────────────────────────────────────────────────

  async listCatalog(): Promise<Array<Json>> {
    return this.getCached(this.catalogCache, () => this.request<Array<Json>>('GET', '/storefront/catalog'));
  }

  async listOcdApps(): Promise<ApiOcdAppTemplate[]> {
    return this.getCached(this.ocdAppsCache, () =>
      this.request<ApiOcdAppTemplate[]>('GET', '/storefront/ocd/apps'),
    );
  }

  async getOcdApp(slug: string): Promise<ApiOcdAppTemplate> {
    const clean = slug.trim().toLowerCase();
    if (!SLUG_REGEX.test(clean)) {
      throw new VaultScopeApiError(400, 'Invalid OCD app slug format');
    }
    return this.request<ApiOcdAppTemplate>('GET', `/storefront/ocd/apps/${encodeURIComponent(clean)}`);
  }

  async getDedicatedOptions(productId: string): Promise<Json> {
    return this.request<Json>('GET', `/storefront/dedicated/products/${uuid(productId, 'product_id')}/options`);
  }

  // ── Account ────────────────────────────────────────────────────────────

  async getKeyInfo(token: string): Promise<Json> {
    return this.request<Json>('GET', '/storefront/api-keys/self', token);
  }

  async listActivity(token: string, limit: number): Promise<Json | Array<Json>> {
    return this.request<Json | Array<Json>>('GET', `/storefront/activity?per_page=${limit}`, token);
  }

  // ── Services ───────────────────────────────────────────────────────────

  async listMyServices(bearerToken: string): Promise<Array<Json>> {
    return this.request<Array<Json>>('GET', '/storefront/services', bearerToken);
  }

  async getService(serviceId: string, token: string): Promise<Json> {
    return this.request<Json>('GET', `/storefront/services/${uuid(serviceId, 'service_id')}`, token);
  }

  async triggerServicePower(
    serviceId: string,
    action: 'start' | 'stop' | 'restart' | 'kill',
    bearerToken: string,
  ): Promise<Json> {
    return this.request<Json>(
      'POST',
      `/storefront/services/${uuid(serviceId, 'service_id')}/${action}`,
      bearerToken,
      {},
    );
  }

  async setServiceCancellation(serviceId: string, cancel: boolean, token: string): Promise<Json> {
    return this.request<Json>(
      'POST',
      `/storefront/services/${uuid(serviceId, 'service_id')}/${cancel ? 'cancel' : 'uncancel'}`,
      token,
      {},
    );
  }

  async reinstallService(serviceId: string, os: string, token: string): Promise<Json> {
    return this.request<Json>('POST', `/storefront/services/${uuid(serviceId, 'service_id')}/reinstall`, token, { os });
  }

  async quoteDedicated(
    productId: string,
    token: string,
    body: { billing_cycle?: string; config_options?: Record<string, number> },
  ): Promise<Json> {
    return this.request<Json>('POST', `/storefront/dedicated/products/${uuid(productId, 'product_id')}/quote`, token, body);
  }

  // ── OCD ────────────────────────────────────────────────────────────────

  async listMyOcdDomains(bearerToken: string, serviceId?: string): Promise<Json> {
    const q = serviceId ? `?service_id=${uuid(serviceId, 'service_id')}` : '';
    return this.request<Json>('GET', `/storefront/ocd/domains${q}`, bearerToken);
  }

  async addOcdDomain(
    token: string,
    body: {
      service_id: string;
      domain_type: 'vaultscope_subdomain' | 'custom_domain';
      domain: string;
      target_port?: number;
    },
  ): Promise<Json> {
    uuid(body.service_id, 'service_id');
    return this.request<Json>('POST', '/storefront/ocd/domains', token, body);
  }

  async verifyOcdDomain(domainId: string, token: string, setAsPrimary: boolean): Promise<Json> {
    return this.request<Json>('POST', `/storefront/ocd/domains/${uuid(domainId, 'domain_id')}/verify`, token, {
      set_as_primary_hostname: setAsPrimary,
    });
  }

  async getOcdLogs(serviceId: string, token: string): Promise<Json> {
    return this.request<Json>('GET', `/storefront/ocd/instances/${uuid(serviceId, 'service_id')}/logs`, token);
  }

  async updateOcdEnv(serviceId: string, env: Record<string, string>, token: string): Promise<Json> {
    return this.request<Json>('PUT', `/storefront/ocd/instances/${uuid(serviceId, 'service_id')}/env`, token, {
      env,
    });
  }

  async listOcdGroups(token: string): Promise<Array<Json>> {
    return this.request<Array<Json>>('GET', '/storefront/ocd/groups', token);
  }

  async listOcdNodes(token: string): Promise<Array<Json>> {
    return this.request<Array<Json>>('GET', '/storefront/ocd/nodes', token);
  }

  async listOcdDatabases(serviceId: string, token: string): Promise<Json | Array<Json>> {
    return this.request<Json | Array<Json>>(
      'GET',
      `/storefront/ocd/instances/${uuid(serviceId, 'service_id')}/databases`,
      token,
    );
  }

  // ── Orders ─────────────────────────────────────────────────────────────

  async checkCoupon(token: string, body: Json): Promise<Json> {
    if (typeof body.product_id !== 'string') throw new VaultScopeApiError(400, 'product_id is required');
    uuid(body.product_id, 'product_id');
    return this.request<Json>('POST', '/storefront/orders/coupon-preview', token, body);
  }

  async placeOrder(token: string, body: Json): Promise<Json> {
    if (typeof body.product_id !== 'string') throw new VaultScopeApiError(400, 'product_id is required');
    uuid(body.product_id, 'product_id');
    return this.request<Json>('POST', '/storefront/orders', token, body);
  }

  // ── Billing ────────────────────────────────────────────────────────────

  async listInvoices(token: string): Promise<Array<Json>> {
    return this.request<Array<Json>>('GET', '/storefront/invoices', token);
  }

  async getBilling(token: string): Promise<Json> {
    return this.request<Json>('GET', '/storefront/billing', token);
  }

  // ── Support ────────────────────────────────────────────────────────────

  async listTickets(token: string): Promise<Array<Json>> {
    return this.request<Array<Json>>('GET', '/storefront/tickets', token);
  }

  async getTicket(ticketId: string, token: string): Promise<Json> {
    return this.request<Json>('GET', `/storefront/tickets/${uuid(ticketId, 'ticket_id')}`, token);
  }

  async createTicket(
    token: string,
    body: { subject: string; content: string; priority: string; category: string; related_service_id?: string },
  ): Promise<Json> {
    if (body.related_service_id) uuid(body.related_service_id, 'related_service_id');
    return this.request<Json>('POST', '/storefront/tickets', token, body);
  }

  async replyTicket(ticketId: string, content: string, token: string): Promise<Json> {
    return this.request<Json>('POST', `/storefront/tickets/${uuid(ticketId, 'ticket_id')}/messages`, token, {
      content,
    });
  }
}
