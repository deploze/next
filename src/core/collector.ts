/**
 * In-memory aggregating collector.
 *
 * Buckets requests by (minute, normalized path) and keeps counters plus a
 * bounded latency reservoir per bucket. Payload size scales with the number
 * of active routes per minute — never with traffic volume.
 *
 * Caps (mirror the server's ingest limits; overridable via remote config):
 *  - 200 distinct (minute, path) buckets per flush — cardinality guard
 *  - 10 deduplicated error samples per flush
 *  - 200 latency samples per bucket (reservoir sampling for p95)
 */

import { normalizePathPattern, normalizeErrorSignature } from './normalize';
import { SCHEMA_VERSION, type IngestPayload, type RemoteConfig } from './protocol';
import { send, type TransportOptions } from './transport';

const DEFAULT_MAX_BUCKETS = 200;
const DEFAULT_MAX_ERROR_SAMPLES = 10;
const RESERVOIR_SIZE = 200;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const DEFAULT_ENDPOINT = 'https://app.deploze.com/api/ingest';

export interface CollectorOptions {
  apiKey?: string;
  endpoint?: string;
  flushIntervalMs?: number;
  /** Disable the automatic interval (callers flush manually / via after()) */
  autoFlush?: boolean;
  /** Injectable for tests */
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export interface RecordInput {
  path: string;
  method?: string;
  status: number;
  durationMs?: number;
  errorMessage?: string;
}

interface Bucket {
  path: string;
  minute: string;
  count: number;
  e5xx: number;
  e4xx: number;
  latencySum: number;
  latencyCount: number;
  reservoir: number[];
  seen: number; // total latency observations, for reservoir sampling
}

interface ErrorSample {
  path: string;
  pattern: string;
  sample: string;
  count: number;
}

export interface Collector {
  record(input: RecordInput): void;
  flush(): Promise<void>;
  stop(): void;
  /** Test/debug introspection */
  pendingBucketCount(): number;
}

function p95(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[Math.max(0, idx)];
}

export function createCollector(options: CollectorOptions = {}): Collector {
  const apiKey = options.apiKey ?? getEnv('DEPLOZE_INGEST_KEY');
  const endpoint =
    options.endpoint ?? getEnv('DEPLOZE_INGEST_URL') ?? DEFAULT_ENDPOINT;
  let flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  let maxBuckets = DEFAULT_MAX_BUCKETS;
  let maxErrorSamples = DEFAULT_MAX_ERROR_SAMPLES;
  const now = options.now ?? Date.now;
  const autoFlush = options.autoFlush !== false;

  const buckets = new Map<string, Bucket>();
  const errorSamples = new Map<string, ErrorSample>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let flushing = false;

  // `next dev` sets NODE_ENV=development; skip ingestion there by default so
  // local dev traffic doesn't get attributed to whatever deploy is currently
  // being monitored in production (stale/uncommitted local git SHAs then
  // trip the ingest route's git-sha mismatch check). Opt back in for local
  // testing via DEPLOZE_ENABLE_DEV=1.
  const isLocalDev =
    getEnv('NODE_ENV') === 'development' && getEnv('DEPLOZE_ENABLE_DEV') !== '1';
  const enabled = Boolean(apiKey) && !isLocalDev;
  if (!enabled) {
    // Missing key (or local dev without opt-in): become a no-op rather than
    // throwing — never break the host app.
    return {
      record() {},
      async flush() {},
      stop() {},
      pendingBucketCount: () => 0,
    };
  }

  const transport: TransportOptions = {
    endpoint,
    apiKey: apiKey as string,
    fetchImpl: options.fetchImpl,
  };

  function startTimer(intervalMs: number): void {
    if (!autoFlush) return;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    timer = setInterval(() => {
      void flush();
    }, intervalMs);
    // Don't hold the process open for the flush timer
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }
  }

  function applyConfig(config: RemoteConfig | undefined): void {
    if (!config) return;

    if (typeof config.max_buckets === 'number') {
      maxBuckets = config.max_buckets;
    }
    if (typeof config.max_error_samples === 'number') {
      maxErrorSamples = config.max_error_samples;
    }
    if (
      typeof config.flush_interval_ms === 'number' &&
      config.flush_interval_ms !== flushIntervalMs
    ) {
      flushIntervalMs = config.flush_interval_ms;
      startTimer(flushIntervalMs);
    }
  }

  function record(input: RecordInput): void {
    try {
      const status = Number(input.status);
      if (!Number.isFinite(status)) return;

      const path = normalizePathPattern(input.path ?? null);
      const minute = new Date(Math.floor(now() / 60_000) * 60_000).toISOString();
      const key = `${minute}|${path}`;

      let bucket = buckets.get(key);
      if (!bucket) {
        if (buckets.size >= maxBuckets) return; // cardinality guard: drop, don't grow
        bucket = {
          path,
          minute,
          count: 0,
          e5xx: 0,
          e4xx: 0,
          latencySum: 0,
          latencyCount: 0,
          reservoir: [],
          seen: 0,
        };
        buckets.set(key, bucket);
      }

      bucket.count += 1;
      if (status >= 500) bucket.e5xx += 1;
      else if (status >= 400) bucket.e4xx += 1;

      const duration = Number(input.durationMs);
      if (Number.isFinite(duration) && duration >= 0) {
        bucket.latencySum += duration;
        bucket.latencyCount += 1;
        bucket.seen += 1;
        if (bucket.reservoir.length < RESERVOIR_SIZE) {
          bucket.reservoir.push(duration);
        } else {
          // Reservoir sampling keeps a uniform sample without unbounded memory
          const j = Math.floor(Math.random() * bucket.seen);
          if (j < RESERVOIR_SIZE) bucket.reservoir[j] = duration;
        }
      }

      if (status >= 500 && input.errorMessage) {
        const pattern = normalizeErrorSignature(input.errorMessage);
        const existing = errorSamples.get(`${path}|${pattern}`);
        if (existing) {
          existing.count += 1;
        } else if (errorSamples.size < maxErrorSamples) {
          errorSamples.set(`${path}|${pattern}`, {
            path,
            pattern,
            sample: input.errorMessage.slice(0, 1000),
            count: 1,
          });
        }
      }
    } catch {
      // record() must never throw into request handling
    }
  }

  async function flush(): Promise<void> {
    if (flushing || (buckets.size === 0 && errorSamples.size === 0)) return;
    flushing = true;

    try {
      // Snapshot + clear before the await so records during the flush
      // land in fresh buckets instead of being lost or double-sent.
      const statRows = [...buckets.values()];
      const errorRows = [...errorSamples.values()];
      buckets.clear();
      errorSamples.clear();

      const payload: IngestPayload = {
        schema_version: SCHEMA_VERSION,
        stats: statRows.map((b) => ({
          path: b.path,
          minute: b.minute,
          total_requests: b.count,
          error_count: b.e5xx,
          client_error_count: b.e4xx,
          avg_latency_ms:
            b.latencyCount > 0 ? Math.round(b.latencySum / b.latencyCount) : undefined,
          p95_latency_ms: p95(b.reservoir),
        })),
        errors: errorRows.map((e) => ({
          path: e.path,
          error_pattern: e.pattern,
          sample_message: e.sample,
          count: e.count,
        })),
      };

      const result = await send(payload, transport);
      // Failed sends drop the payload by design — bounded memory over completeness.
      if (result.ok) {
        applyConfig(result.config);
      }
    } finally {
      flushing = false;
    }
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  startTimer(flushIntervalMs);

  return { record, flush, stop, pendingBucketCount: () => buckets.size };
}

function getEnv(name: string): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (globalThis as any).process?.env?.[name];
  } catch {
    return undefined;
  }
}
