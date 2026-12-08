import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

const dsn = process.env.SENTRY_DSN?.trim();
const environment =
  process.env.SENTRY_ENVIRONMENT?.trim() ||
  process.env.NODE_ENV?.trim() ||
  'development';
const isTest = environment === 'test' || process.env.VITEST === 'true';

function scrubString(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/vs_live_[A-Za-z0-9_-]+/g, '[REDACTED_API_KEY]')
    .replace(
      /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
      '[REDACTED_JWT]',
    );
}

function scrubValue(val: unknown, depth = 0): unknown {
  if (depth > 5 || val == null) return val;
  if (typeof val === 'string') return scrubString(val);
  if (Array.isArray(val)) return val.map((item) => scrubValue(item, depth + 1));
  if (typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (/^(authorization|cookie|set-cookie|token|secret|password|api_key|x-vaultscope-mcp-gateway)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

if (dsn && !isTest) {
  Sentry.init({
    dsn,
    environment,
    release: process.env.SENTRY_RELEASE?.trim() || undefined,
    integrations: [
      nodeProfilingIntegration(),
      Sentry.consoleLoggingIntegration({ levels: ['warn', 'error'] }),
    ],
    tracesSampleRate: environment === 'production' ? 0.1 : 1.0,
    profileSessionSampleRate: environment === 'production' ? 0.1 : 1.0,
    profileLifecycle: 'trace',
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      mcp: {
        inputs: false,
        outputs: false,
      },
    },
    beforeSend(event) {
      return scrubValue(event) as typeof event;
    },
  });
}
