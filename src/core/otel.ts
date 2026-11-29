/**
 * OpenTelemetry span processor — automatic per-route capture.
 *
 * Next.js emits a span for every request when an OTel tracer provider is
 * registered (via @vercel/otel or a raw OTel SDK). The root request span
 * carries the normalized route, HTTP status, method, and duration — so a
 * span processor can record request counts, latency, AND error samples for
 * every route with ZERO per-route code. This is the recommended automatic
 * path; `withDeploze`/`trackRequest` remain manual escape hatches.
 *
 * Zero runtime dependencies: the OTel `SpanProcessor` interface is
 * duck-typed by the tracer provider, and `ReadableSpan` is plain data — so
 * we model only the fields we read as local structural types.
 */

import type { Collector } from './collector';
import { getCollector, scheduleFlush } from './singleton';

/** OTel HrTime: [seconds, nanoseconds]. */
type HrTime = [number, number];

/** The subset of OTel's ReadableSpan we consume. */
interface ReadableSpanLike {
  name: string;
  attributes: Record<string, unknown>;
  startTime: HrTime;
  endTime: HrTime;
  events?: Array<{ name: string; attributes?: Record<string, unknown> }>;
}

/** Structural match for OTel's SpanProcessor (methods are duck-typed). */
export interface SpanProcessorLike {
  onStart(span: unknown, parentContext?: unknown): void;
  onEnd(span: ReadableSpanLike): void;
  shutdown(): Promise<void>;
  forceFlush(): Promise<void>;
}

// Next.js span attribute keys.
const NEXT_SPAN_TYPE = 'next.span_type';
const NEXT_ROUTE = 'next.route';
const HTTP_ROUTE = 'http.route';
const HTTP_TARGET = 'http.target';
const HTTP_STATUS = 'http.status_code';
const HTTP_METHOD = 'http.method';
// User-agent attribute keys (old and new OTel semantic conventions).
const HTTP_USER_AGENT = 'http.user_agent';
const USER_AGENT_ORIGINAL = 'user_agent.original';

// The root request span — the only one with a final status code. Filtering
// to it avoids double-counting Next's child spans (render, fetch, etc.).
const REQUEST_SPAN_TYPE = 'BaseServer.handleRequest';

// Deploze's own synthetic monitor probes the app during the monitoring window.
// Recognizing its User-Agent lets us drop that traffic so the tool's health
// checks don't pollute the very metrics they're being compared against.
export const SYNTHETIC_USER_AGENT_MARKER = 'Deploze-SyntheticMonitor';

export function isSyntheticUserAgent(ua: string | null | undefined): boolean {
  return typeof ua === 'string' && ua.includes(SYNTHETIC_USER_AGENT_MARKER);
}

function hrToMs(start: HrTime, end: HrTime): number {
  return (end[0] - start[0]) * 1e3 + (end[1] - start[1]) / 1e6;
}

/**
 * Convert Next's dynamic route template to the SDK's `:param` form so
 * buckets merge with value-based normalization:
 *   /users/[id]        -> /users/:id
 *   /blog/[...slug]    -> /blog/:slug
 *   /shop/[[...path]]  -> /shop/:path
 */
export function bracketRouteToPattern(route: string): string {
  return route.replace(/\[(?:\[?\.\.\.)?([^\]]+?)\]\]?/g, (_m, name) => `:${name}`);
}

export interface DeplozeSpanProcessorOptions {
  /** Injectable for tests; defaults to the shared singleton. */
  collector?: Collector;
}

export class DeplozeSpanProcessor implements SpanProcessorLike {
  private readonly collector: Collector;

  constructor(options: DeplozeSpanProcessorOptions = {}) {
    this.collector = options.collector ?? getCollector();
  }

  onStart(): void {
    // No-op: we only record on completion.
  }

  onEnd(span: ReadableSpanLike): void {
    try {
      const attrs = span.attributes || {};
      if (attrs[NEXT_SPAN_TYPE] !== REQUEST_SPAN_TYPE) return;

      // Drop Deploze synthetic-monitor probe traffic so it never lands in the
      // deploy's own metrics.
      const ua = attrs[USER_AGENT_ORIGINAL] ?? attrs[HTTP_USER_AGENT];
      if (isSyntheticUserAgent(typeof ua === 'string' ? ua : undefined)) return;

      const status = Number(attrs[HTTP_STATUS]);
      if (!Number.isFinite(status)) return;

      const rawRoute = (attrs[NEXT_ROUTE] ?? attrs[HTTP_ROUTE] ?? attrs[HTTP_TARGET]) as
        | string
        | undefined;
      if (!rawRoute) return;

      const path = bracketRouteToPattern(String(rawRoute));
      const method = attrs[HTTP_METHOD] != null ? String(attrs[HTTP_METHOD]) : undefined;
      const durationMs = hrToMs(span.startTime, span.endTime);

      // Pull the error message from the span's exception event (Next records
      // unhandled errors there) so the OTel path is self-sufficient — no
      // separate onRequestError export needed (which would double-count).
      let errorMessage: string | undefined;
      if (status >= 500 && Array.isArray(span.events)) {
        const ex = span.events.find((e) => e.name === 'exception');
        const message = ex?.attributes?.['exception.message'] ?? ex?.attributes?.['exception.type'];
        if (message) errorMessage = String(message);
      }

      this.collector.record({
        path,
        method,
        status,
        durationMs: Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : undefined,
        errorMessage,
      });
      scheduleFlush();
    } catch {
      // A span processor must never throw into the OTel pipeline.
    }
  }

  async forceFlush(): Promise<void> {
    await this.collector.flush();
  }

  async shutdown(): Promise<void> {
    await this.collector.flush();
  }
}

/**
 * One-line convenience: register OpenTelemetry (via @vercel/otel, which
 * ships as a dependency of this package) with the Deploze span processor.
 * Call from `instrumentation.ts`'s `register()`.
 *
 * Prefer the explicit form when you already configure OTel yourself:
 *   registerOTel({ serviceName, spanProcessors: [new DeplozeSpanProcessor()] })
 *
 * Falls back to error-only mode (a helpful warning) if @vercel/otel can't be
 * resolved at runtime (e.g. an unusual bundler/edge setup), so it never
 * throws during app startup.
 */
export async function registerDeploze(options: { serviceName?: string } = {}): Promise<void> {
  // Boot the collector (starts the flush interval) regardless of OTel.
  getCollector();

  try {
    // Literal specifier (not a variable) so bundlers can statically analyze
    // and externalize this import — a variable specifier defeats webpack's
    // static analysis and fails to resolve at runtime in Next's server bundle.
    const mod = (await import('@vercel/otel')) as {
      registerOTel?: (opts: { serviceName?: string; spanProcessors?: SpanProcessorLike[] }) => void;
    };
    if (typeof mod.registerOTel !== 'function') {
      throw new Error('registerOTel export not found');
    }
    mod.registerOTel({
      serviceName: options.serviceName ?? 'deploze-app',
      spanProcessors: [new DeplozeSpanProcessor()],
    });
  } catch {
    console.warn(
      '[deploze] Could not load @vercel/otel for automatic per-route capture. ' +
        'Wrap handlers with withDeploze() or call trackRequest() manually instead. ' +
        'Continuing in error-only mode.',
    );
  }
}
