import * as Sentry from '@sentry/node';
import { nodeProfilingIntegration } from '@sentry/profiling-node';

const dsn = process.env.SENTRY_DSN?.trim();
const environment =
  process.env.SENTRY_ENVIRONMENT?.trim() ||
  process.env.NODE_ENV?.trim() ||
  'development';
const isTest = environment === 'test' || process.env.VITEST === 'true';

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
    },
  });
}
