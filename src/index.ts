/**
 * @deploze/next — Deploze ingestion SDK for Next.js
 *
 * Recommended (automatic per-route capture — requests, latency, errors):
 *   npm i @deploze/next
 *   # set DEPLOZE_INGEST_KEY in your environment (dpi_... from repo settings)
 *
 * @vercel/otel ships as a dependency of this package — no separate install.
 *
 *   // instrumentation.ts (project root or src/):
 *   import { registerOTel } from '@vercel/otel';
 *   import { DeplozeSpanProcessor } from '@deploze/next';
 *   export function register() {
 *     registerOTel({ serviceName: 'my-app', spanProcessors: [new DeplozeSpanProcessor()] });
 *   }
 *
 * No per-route edits: Next.js emits a span for every request and the
 * processor records it. When using the span processor you do NOT also
 * export `onRequestError` (it would double-count errors).
 *
 * Fallbacks when you can't run OTel:
 *   - error-only: `export { register, onRequestError } from '@deploze/next'`
 *   - manual success capture: wrap handlers with `withDeploze`, or call
 *     `trackRequest` from middleware / a custom server.
 */

import { getCollector, scheduleFlush } from './core/singleton';
import { isSyntheticUserAgent } from './core/otel';

/**
 * Next.js instrumentation hook. Called once per server instance start.
 * Boots the collector; use this together with `onRequestError` for the
 * error-only fallback path (the OTel span processor supersedes it).
 */
export function register(): void {
  getCollector();

  // Flush on process shutdown where the runtime allows it
  const proc = (globalThis as { process?: NodeJS.Process }).process;
  if (proc?.on) {
    proc.on('beforeExit', () => {
      void getCollector().flush();
    });
  }
}

/**
 * Next.js instrumentation error hook — captures uncaught request errors
 * (server components, route handlers, middleware).
 */
export function onRequestError(
  error: unknown,
  request: { path: string; method: string },
): void {
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
  getCollector().record({
    path: request.path,
    method: request.method,
    status: 500,
    errorMessage: message,
  });
  // On serverless the interval timer never fires once the instance is
  // frozen — without this, error samples recorded here could sit in memory
  // until the instance is reclaimed and be lost.
  scheduleFlush();
}

/**
 * Record a completed request explicitly (for middleware or custom servers).
 */
export function trackRequest(input: {
  path: string;
  method?: string;
  status: number;
  durationMs?: number;
  errorMessage?: string;
}): void {
  getCollector().record(input);
  scheduleFlush();
}

type RouteHandler<Ctx> = (request: Request, context: Ctx) => Response | Promise<Response>;

/**
 * Wrap a route handler to record status + latency for every invocation.
 *
 *   export const GET = withDeploze(async (req) => { ... });
 */
export function withDeploze<Ctx = unknown>(handler: RouteHandler<Ctx>): RouteHandler<Ctx> {
  return async (request: Request, context: Ctx) => {
    // Skip Deploze's own synthetic-monitor probes — don't record them as app
    // traffic (they'd pollute the deploy's metrics).
    if (isSyntheticUserAgent(request.headers.get('user-agent'))) {
      return handler(request, context);
    }

    const start = Date.now();
    const path = safePathname(request.url);
    try {
      const response = await handler(request, context);
      getCollector().record({
        path,
        method: request.method,
        status: response.status,
        durationMs: Date.now() - start,
      });
      scheduleFlush();
      return response;
    } catch (error) {
      getCollector().record({
        path,
        method: request.method,
        status: 500,
        durationMs: Date.now() - start,
        errorMessage: error instanceof Error ? error.message : 'Unknown error',
      });
      scheduleFlush();
      throw error;
    }
  };
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url || '/unknown';
  }
}

/** Force a flush — useful in tests and short-lived scripts. */
export async function flush(): Promise<void> {
  await getCollector().flush();
}

export { createCollector } from './core/collector';
export type { Collector, CollectorOptions, RecordInput } from './core/collector';

// Automatic per-route capture via OpenTelemetry (recommended)
export {
  DeplozeSpanProcessor,
  registerDeploze,
  bracketRouteToPattern,
} from './core/otel';
export type { SpanProcessorLike, DeplozeSpanProcessorOptions } from './core/otel';
