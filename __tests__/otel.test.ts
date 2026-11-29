import { describe, it, expect, vi } from 'vitest';
import {
  DeplozeSpanProcessor,
  bracketRouteToPattern,
  isSyntheticUserAgent,
} from '../src/core/otel';
import type { RecordInput } from '../src/core/collector';

/** Minimal fake collector capturing record() calls. */
function fakeCollector() {
  const records: RecordInput[] = [];
  return {
    collector: {
      record: (input: RecordInput) => {
        records.push(input);
      },
      flush: async () => {},
      stop: () => {},
      pendingBucketCount: () => 0,
    },
    records,
  };
}

/** Build a Next.js-style ReadableSpan. startTime/endTime are HrTime tuples. */
function requestSpan(overrides: Record<string, unknown> = {}, events?: unknown[]) {
  return {
    name: 'GET /api/users/[id]',
    attributes: {
      'next.span_type': 'BaseServer.handleRequest',
      'next.route': '/api/users/[id]',
      'http.method': 'GET',
      'http.status_code': 200,
      ...overrides,
    },
    startTime: [1000, 0] as [number, number],
    endTime: [1000, 87_000_000] as [number, number], // +87ms
    events,
  };
}

describe('bracketRouteToPattern', () => {
  it('converts Next dynamic segments to :param form', () => {
    expect(bracketRouteToPattern('/api/users/[id]')).toBe('/api/users/:id');
    expect(bracketRouteToPattern('/blog/[...slug]')).toBe('/blog/:slug');
    expect(bracketRouteToPattern('/shop/[[...path]]')).toBe('/shop/:path');
    expect(bracketRouteToPattern('/static/page')).toBe('/static/page');
    expect(bracketRouteToPattern('/a/[x]/b/[y]')).toBe('/a/:x/b/:y');
  });
});

describe('DeplozeSpanProcessor', () => {
  it('records path, method, status, and latency from a request span', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(requestSpan() as never);

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      path: '/api/users/:id',
      method: 'GET',
      status: 200,
      durationMs: 87,
    });
  });

  it('extracts the error message from the span exception event on a 5xx', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(
      requestSpan({ 'http.status_code': 500 }, [
        {
          name: 'exception',
          attributes: { 'exception.message': 'Cannot read property id of undefined' },
        },
      ]) as never,
    );

    expect(records[0]).toMatchObject({
      status: 500,
      errorMessage: 'Cannot read property id of undefined',
    });
  });

  it('ignores non-request spans (render, fetch, etc.) to avoid double counting', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(
      requestSpan({ 'next.span_type': 'BaseServer.renderToResponse' }) as never,
    );
    expect(records).toHaveLength(0);
  });

  it('skips spans without a status code', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    const span = requestSpan();
    delete (span.attributes as Record<string, unknown>)['http.status_code'];
    proc.onEnd(span as never);
    expect(records).toHaveLength(0);
  });

  it('falls back to http.route then http.target when next.route is absent', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    const span = requestSpan({ 'http.route': '/health', 'http.target': '/health?x=1' });
    delete (span.attributes as Record<string, unknown>)['next.route'];
    proc.onEnd(span as never);
    expect(records[0]).toMatchObject({ path: '/health' });
  });

  it('never throws on a malformed span', () => {
    const { collector } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });
    expect(() => proc.onEnd({} as never)).not.toThrow();
  });

  it('drops Deploze synthetic-monitor probe traffic (user_agent.original)', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(
      requestSpan({ 'user_agent.original': 'Deploze-SyntheticMonitor/1.0' }) as never,
    );
    expect(records).toHaveLength(0);
  });

  it('drops synthetic-monitor traffic via the legacy http.user_agent key too', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(
      requestSpan({ 'http.user_agent': 'Deploze-SyntheticMonitor/1.0' }) as never,
    );
    expect(records).toHaveLength(0);
  });

  it('still records normal browser/user traffic', () => {
    const { collector, records } = fakeCollector();
    const proc = new DeplozeSpanProcessor({ collector: collector as never });

    proc.onEnd(requestSpan({ 'user_agent.original': 'Mozilla/5.0' }) as never);
    expect(records).toHaveLength(1);
  });
});

describe('isSyntheticUserAgent', () => {
  it('matches the Deploze synthetic monitor UA', () => {
    expect(isSyntheticUserAgent('Deploze-SyntheticMonitor/1.0')).toBe(true);
  });

  it('does not match real user agents or empty values', () => {
    expect(isSyntheticUserAgent('Mozilla/5.0')).toBe(false);
    expect(isSyntheticUserAgent(null)).toBe(false);
    expect(isSyntheticUserAgent(undefined)).toBe(false);
  });
});
