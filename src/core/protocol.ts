/**
 * Wire-protocol types for POST /api/ingest.
 *
 * These are the shared contract between every Deploze SDK and the
 * ingest server. Keep this module dependency-free so future SDKs
 * (or non-JS ports following PROTOCOL.md) can mirror it exactly.
 */

/** Current payload schema version. Bump when the wire shape changes incompatibly. */
export const SCHEMA_VERSION = 1 as const;

export interface IngestStatRow {
  path: string;
  minute: string;
  total_requests: number;
  error_count: number;
  client_error_count: number;
  avg_latency_ms?: number;
  p95_latency_ms?: number;
}

export interface IngestErrorRow {
  path: string;
  error_pattern: string;
  sample_message?: string;
  count?: number;
}

export interface IngestPayload {
  /** Absent or 1 today; older SDKs omit it and the server defaults to 1. */
  schema_version?: number;
  stats: IngestStatRow[];
  errors: IngestErrorRow[];
}

/**
 * Server-pushed knobs. Every field is optional — SDKs MUST tolerate
 * a partial or fully absent config and keep their current defaults.
 */
export interface RemoteConfig {
  /** Flush interval in milliseconds (e.g. 30000). */
  flush_interval_ms?: number;
  /** Max distinct (minute, path) buckets kept in memory per flush. */
  max_buckets?: number;
  /** Max deduplicated error samples kept per flush. */
  max_error_samples?: number;
}

export interface IngestResponse {
  received: number;
  errors_received: number;
  deploy_id: string | null;
  upserted: number;
  config?: RemoteConfig;
}

export interface SendResult {
  ok: boolean;
  config?: RemoteConfig;
  /**
   * The server answered and did not store the payload (429, or a 5xx), so it
   * can be sent again without being counted twice. Never set for a network
   * error or timeout: the server may have stored it.
   */
  retryable?: boolean;
  /** Seconds the server asked to wait (Retry-After), when it said. */
  retryAfterSeconds?: number;
}
