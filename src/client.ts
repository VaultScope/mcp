import type { ApiOcdAppTemplate } from './tiers.js';

export interface VaultScopeApiClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export class VaultScopeApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'VaultScopeApiError';
  }
}

export class VaultScopeApiClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: VaultScopeApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    bearerToken?: string,
    body?: unknown,
  ): Promise<T> {
    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (bearerToken) {
      headers.Authorization = `Bearer ${bearerToken}`;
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

      const rawText = await response.text();
      if (!response.ok) {
        let message = `VaultScope API HTTP ${response.status}`;
        try {
          const errJson = JSON.parse(rawText) as { error?: string; message?: string };
          message = errJson.error || errJson.message || message;
        } catch {
          if (rawText.trim()) message = `${message}: ${rawText.trim().slice(0, 200)}`;
        }
        throw new VaultScopeApiError(response.status, message);
      }

      return rawText ? (JSON.parse(rawText) as T) : ({} as T);
    } finally {
      clearTimeout(timer);
    }
  }

  async listCatalog(): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>('GET', '/storefront/catalog');
  }

  async listOcdApps(): Promise<ApiOcdAppTemplate[]> {
    return this.request<ApiOcdAppTemplate[]>('GET', '/storefront/ocd/apps');
  }

  async getOcdApp(slug: string): Promise<ApiOcdAppTemplate> {
    return this.request<ApiOcdAppTemplate>(
      'GET',
      `/storefront/ocd/apps/${encodeURIComponent(slug.trim().toLowerCase())}`,
    );
  }

  async listMyServices(bearerToken: string): Promise<Array<Record<string, unknown>>> {
    return this.request<Array<Record<string, unknown>>>('GET', '/storefront/services', bearerToken);
  }

  async triggerServicePower(
    serviceId: string,
    action: 'start' | 'stop' | 'restart',
    bearerToken: string,
  ): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>(
      'POST',
      `/storefront/services/${encodeURIComponent(serviceId)}/${action}`,
      bearerToken,
      {},
    );
  }

  async listMyOcdDomains(bearerToken: string): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>('GET', '/storefront/ocd/domains', bearerToken);
  }
}
