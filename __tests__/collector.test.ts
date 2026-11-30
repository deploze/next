import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createCollector } from '../src/core/collector';
import type { IngestPayload, RemoteConfig } from '../src/core/protocol';

function mockFetch(status = 200, responseBody: { config?: RemoteConfig } = {}) {
  const calls: IngestPayload[] = [];
  const impl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    calls.push(JSON.parse(String(init?.body)));
    return {
      ok: status < 400,
      status,
      async json() {
        return responseBody;
      },
    } as Response;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

describe('createCollector', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T12:00:30Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('aggregates requests into per-(minute, path) buckets', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl });

    c.record({ path: '/api/users/101', status: 200, durationMs: 100 });
    c.record({ path: '/api/users/202', status: 200, durationMs: 300 });
    c.record({ path: '/api/users/303', status: 502, durationMs: 50, errorMessage: 'Bad gateway' });
    c.record({ path: '/api/users/404', status: 404 });
    c.record({ path: '/api/other', status: 200, durationMs: 10 });

    await c.flush();

    expect(calls).toHaveLength(1);
    const payload = calls[0];
    expect(payload.schema_version).toBe(1);
    expect(payload.stats).toHaveLength(2);

    const users = payload.stats.find((s) => s.path === '/api/users/:id');
    const other = payload.stats.find((s) => s.path === '/api/other');
    expect(other).toMatchObject({ total_requests: 1, error_count: 0, client_error_count: 0 });
    expect(users).toMatchObject({
      total_requests: 4,
      error_count: 1,
      client_error_count: 1,
    });

    // minute is floored
    expect(payload.stats[0].minute).toBe('2026-07-05T12:00:00.000Z');
  });

  it('computes weighted avg and p95 latency', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl });

    for (let i = 1; i <= 100; i++) {
      c.record({ path: '/api/data', status: 200, durationMs: i });
    }
    await c.flush();

    const stat = calls[0].stats[0];
    expect(stat.avg_latency_ms).toBe(51); // mean of 1..100 rounded
    expect(stat.p95_latency_ms).toBe(95);
  });

  it('counts 5xx and 4xx separately and dedupes error samples by signature', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl });

    c.record({ path: '/api/pay', status: 500, errorMessage: 'Timeout for order 1234567' });
    c.record({ path: '/api/pay', status: 500, errorMessage: 'Timeout for order 7654321' });
    c.record({ path: '/api/pay', status: 400 });
    await c.flush();

    const stat = calls[0].stats[0];
    expect(stat.error_count).toBe(2);
    expect(stat.client_error_count).toBe(1);
    expect(calls[0].errors).toHaveLength(1);
    expect(calls[0].errors[0].count).toBe(2);
    expect(calls[0].errors[0].error_pattern).toContain('{ID}');
  });

  it('caps bucket cardinality at 200 distinct paths', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl });

    for (let i = 0; i < 300; i++) {
      c.record({ path: `/api/spam-${'x'.repeat(1)}${i}-route`, status: 200 });
    }
    expect(c.pendingBucketCount()).toBeLessThanOrEqual(200);
    await c.flush();
    expect(calls[0].stats.length).toBeLessThanOrEqual(200);
  });

  it('flushes automatically on the interval', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({
      apiKey: 'dpi_test',
      flushIntervalMs: 30_000,
      fetchImpl: impl,
    });

    c.record({ path: '/api/x', status: 200 });
    expect(calls).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);

    // No pending data → no empty flush
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);

    c.stop();
  });

  it('never throws when the transport fails, and drops the payload', async () => {
    const failingFetch = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: failingFetch });
    c.record({ path: '/api/x', status: 200 });

    await expect(c.flush()).resolves.toBeUndefined();
    expect(c.pendingBucketCount()).toBe(0); // dropped, not retried
  });

  it('is a silent no-op without an API key', async () => {
    const { impl, calls } = mockFetch();
    const c = createCollector({ autoFlush: false, fetchImpl: impl });

    c.record({ path: '/api/x', status: 200 });
    await c.flush();

    expect(calls).toHaveLength(0);
    expect(c.pendingBucketCount()).toBe(0);
  });

  it('applies remote config caps from a successful flush response', async () => {
    const { impl, calls } = mockFetch(200, {
      config: { max_buckets: 2, max_error_samples: 1 },
    });
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl });

    // First flush establishes remote caps
    c.record({ path: '/api/a', status: 200 });
    await c.flush();
    expect(calls).toHaveLength(1);

    // Only 2 buckets should stick under the remote max_buckets=2
    c.record({ path: '/api/b', status: 200 });
    c.record({ path: '/api/c', status: 200 });
    c.record({ path: '/api/d', status: 200 });
    expect(c.pendingBucketCount()).toBeLessThanOrEqual(2);

    // Only 1 error sample under the remote max_error_samples=1
    c.record({ path: '/api/b', status: 500, errorMessage: 'boom one' });
    c.record({ path: '/api/c', status: 500, errorMessage: 'boom two different' });
    await c.flush();
    expect(calls[1].errors.length).toBeLessThanOrEqual(1);
  });

  it('restarts the flush interval when remote config changes it', async () => {
    const { impl, calls } = mockFetch(200, {
      config: { flush_interval_ms: 10_000 },
    });
    const c = createCollector({
      apiKey: 'dpi_test',
      flushIntervalMs: 30_000,
      fetchImpl: impl,
    });

    c.record({ path: '/api/x', status: 200 });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toHaveLength(1);

    // After remote config, next flush should fire at 10s, not 30s
    c.record({ path: '/api/y', status: 200 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toHaveLength(2);

    c.stop();
  });

  it('records arriving during a flush are not lost', async () => {
    let resolveFetch!: (v: Response) => void;
    const calls: IngestPayload[] = [];
    let firstCall = true;
    const okResponse = {
      ok: true,
      status: 200,
      async json() {
        return {};
      },
    } as Response;
    const slowFetch = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      calls.push(JSON.parse(String(init?.body)));
      if (firstCall) {
        firstCall = false;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }
      return okResponse;
    }) as unknown as typeof fetch;

    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: slowFetch });
    c.record({ path: '/api/a', status: 200 });

    const flushPromise = c.flush();
    // Arrives while the transport is in-flight
    c.record({ path: '/api/b', status: 200 });

    // getBuildId() does its own async work before fetchImpl is invoked, so
    // wait for the in-flight call rather than assuming it happened synchronously.
    await vi.waitFor(() => expect(slowFetch).toHaveBeenCalledTimes(1));
    resolveFetch(okResponse);
    await flushPromise;

    expect(c.pendingBucketCount()).toBe(1); // /api/b waits for the next flush
    await c.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1].stats[0].path).toBe('/api/b');
  });
});

describe('flush pacing and refused payloads', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-05T12:00:30Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function respond(...statuses: (number | 'network' | { status: number; retryAfter: string })[]) {
    const calls: IngestPayload[] = [];
    const queue = [...statuses];
    const impl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      calls.push(JSON.parse(String(init?.body)));
      const next = queue.length > 1 ? queue.shift()! : queue[0];
      if (next === 'network') throw new TypeError('fetch failed');
      const status = typeof next === 'number' ? next : next.status;
      const retryAfter = typeof next === 'number' ? null : next.retryAfter;
      return {
        ok: status < 400,
        status,
        headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? retryAfter : null) },
        async json() {
          return {};
        },
      } as unknown as Response;
    });
    return { impl: impl as unknown as typeof fetch, calls };
  }

  it('sends at most once per interval however many requests ask', async () => {
    const { impl, calls } = respond(200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });

    // The first flush of an instance goes out at once.
    c.record({ path: '/a', status: 200 });
    expect(c.isFlushDue()).toBe(true);
    await c.flushIfDue();
    expect(calls).toHaveLength(1);

    // 100 requests over the next 20 seconds: none sends.
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(200);
      c.record({ path: '/a', status: 200 });
      await c.flushIfDue();
    }
    expect(calls).toHaveLength(1);

    // Once the interval has passed, one flush carries all of them.
    vi.advanceTimersByTime(10_000);
    await c.flushIfDue();
    expect(calls).toHaveLength(2);
    expect(calls[1].stats.reduce((n, s) => n + s.total_requests, 0)).toBe(100);
  });

  it('keeps a payload the server refused (429) and sends it with the next flush', async () => {
    const { impl, calls } = respond(429, 200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });

    c.record({ path: '/a', status: 200, durationMs: 10 });
    c.record({ path: '/a', status: 500, durationMs: 30, errorMessage: 'boom' });
    await c.flushIfDue();
    expect(calls).toHaveLength(1);
    expect(c.pendingBucketCount()).toBe(1);

    c.record({ path: '/a', status: 200, durationMs: 20 });
    vi.advanceTimersByTime(29_000);
    expect(c.isFlushDue()).toBe(false); // backing off
    vi.advanceTimersByTime(1_000);
    await c.flushIfDue();

    expect(calls).toHaveLength(2);
    expect(calls[1].stats).toEqual([
      expect.objectContaining({ path: '/a', total_requests: 3, error_count: 1, avg_latency_ms: 20 }),
    ]);
    expect(calls[1].errors).toEqual([expect.objectContaining({ count: 1 })]);
    expect(c.pendingBucketCount()).toBe(0);
  });

  it('waits as long as Retry-After says when that is longer than the interval', async () => {
    const { impl, calls } = respond({ status: 503, retryAfter: '120' }, 200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });
    c.record({ path: '/a', status: 200 });
    await c.flushIfDue();
    vi.advanceTimersByTime(60_000);
    await c.flushIfDue();
    expect(calls).toHaveLength(1);
    vi.advanceTimersByTime(60_000);
    await c.flushIfDue();
    expect(calls).toHaveLength(2);
  });

  it('drops a payload lost to a network error, which the server may have stored', async () => {
    const { impl, calls } = respond('network', 200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });
    c.record({ path: '/a', status: 200 });
    await c.flushIfDue();
    expect(calls).toHaveLength(1);
    expect(c.pendingBucketCount()).toBe(0);
  });

  it('drops refused buckets older than 15 minutes instead of retrying them for ever', async () => {
    const { impl, calls } = respond(429);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });
    c.record({ path: '/old', status: 200 });
    for (let i = 0; i < 40; i++) {
      vi.advanceTimersByTime(30_000);
      await c.flushIfDue();
    }
    // Sent while young enough to keep; then dropped.
    expect(calls.length).toBeGreaterThan(1);
    expect(c.pendingBucketCount()).toBe(0);
  });

  it.each([400, 401, 413, 502, 504])('drops a payload answered with %i', async (status) => {
    const { impl, calls } = respond(status, 200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });
    c.record({ path: '/a', status: 200 });
    await c.flushIfDue();
    expect(calls).toHaveLength(1);
    expect(c.pendingBucketCount()).toBe(0);
    // No back-off either: the next flush is due after one interval.
    c.record({ path: '/b', status: 200 });
    vi.advanceTimersByTime(30_000);
    await c.flushIfDue();
    expect(calls[1].stats.map((s) => s.path)).toEqual(['/b']);
  });

  it('flush() still sends at once (shutdown), whatever the interval', async () => {
    const { impl, calls } = respond(200);
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl: impl, flushIntervalMs: 30_000 });
    c.record({ path: '/a', status: 200 });
    await c.flush();
    c.record({ path: '/a', status: 200 });
    await c.flush();
    expect(calls).toHaveLength(2);
  });
});

describe('User-Agent', () => {
  it('names the version in package.json, so the server sees which release runs', async () => {
    const { readFileSync } = await import('node:fs');
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    let userAgent: string | undefined;
    const fetchImpl = vi.fn(async (_url: unknown, init?: { headers?: Record<string, string> }) => {
      userAgent = init?.headers?.['User-Agent'];
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;
    const c = createCollector({ apiKey: 'dpi_test', autoFlush: false, fetchImpl });
    c.record({ path: '/a', status: 200 });
    await c.flush();
    expect(userAgent).toBe(`@deploze/next/${version}`);
  });
});
