/**
 * Fire-and-forget transport.
 *
 * Invariants:
 *  - NEVER throws — a monitoring SDK must not be able to crash the host app.
 *  - Bounded time: 3s timeout per flush attempt.
 *  - No retry queue: on failure the payload is dropped (the next flush
 *    carries fresh data; losing one 30s bucket is acceptable by design).
 *  - On success, parses the JSON body for an optional remote-config object
 *    the collector can apply without an SDK version bump.
 */

import { getBuildId } from './build-id';
import {
  SCHEMA_VERSION,
  type IngestPayload,
  type RemoteConfig,
  type SendResult,
} from './protocol';

export type { IngestPayload, RemoteConfig, SendResult } from './protocol';

/** Installed @deploze/next version — bump alongside package.json on release. */
const SDK_VERSION = '0.1.1';

export interface TransportOptions {
  endpoint: string;
  apiKey: string;
  timeoutMs?: number;
  /** Injectable for tests */
  fetchImpl?: typeof fetch;
}

function parseRemoteConfig(body: unknown): RemoteConfig | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const raw = (body as { config?: unknown }).config;
  if (!raw || typeof raw !== 'object') return undefined;

  const cfg = raw as Record<string, unknown>;
  const config: RemoteConfig = {};

  const flush = Number(cfg.flush_interval_ms);
  if (Number.isFinite(flush) && flush >= 1_000 && flush <= 600_000) {
    config.flush_interval_ms = Math.floor(flush);
  }

  const buckets = Number(cfg.max_buckets);
  if (Number.isFinite(buckets) && buckets >= 1 && buckets <= 10_000) {
    config.max_buckets = Math.floor(buckets);
  }

  const samples = Number(cfg.max_error_samples);
  if (Number.isFinite(samples) && samples >= 1 && samples <= 1_000) {
    config.max_error_samples = Math.floor(samples);
  }

  return Object.keys(config).length > 0 ? config : undefined;
}

export async function send(payload: IngestPayload, options: TransportOptions): Promise<SendResult> {
  const { endpoint, apiKey, timeoutMs = 3000 } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  if (typeof fetchImpl !== 'function') return { ok: false };

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const body: IngestPayload = {
      schema_version: payload.schema_version ?? SCHEMA_VERSION,
      stats: payload.stats,
      errors: payload.errors,
    };

    const buildId = await getBuildId();
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': `@deploze/next/${SDK_VERSION}`,
    };
    if (buildId) headers['X-Deploze-Git-Sha'] = buildId;

    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      keepalive: true,
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      // Re-send only what the server refused without storing it: the rate
      // limit (429), and a failed write or an unavailable function (500,
      // 503). A 502 or 504 can come after the rows were written, and the
      // server adds counts, so re-sending those would count them twice.
      const retryable = res.status === 429 || res.status === 500 || res.status === 503;
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      return {
        ok: false,
        retryable,
        ...(retryable && Number.isFinite(retryAfter) && retryAfter > 0 ? { retryAfterSeconds: retryAfter } : {}),
      };
    }

    let config: RemoteConfig | undefined;
    try {
      // Response.json may not exist on minimal mocks — fall back to .text().
      const parsed =
        typeof res.json === 'function'
          ? await res.json()
          : typeof res.text === 'function'
            ? JSON.parse(await res.text())
            : undefined;
      config = parseRemoteConfig(parsed);
    } catch {
      // Body parse failure is fine — config is optional.
    }

    return { ok: true, config };
  } catch {
    // Swallow everything: network errors, aborts, serialization issues.
    return { ok: false };
  }
}
