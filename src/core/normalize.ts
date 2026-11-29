/**
 * Path and error normalization.
 *
 * normalizePathPattern is a port of the server's canonical implementation
 * (deploy/src/lib/monitoring/endpoint-monitoring.ts). The server re-runs
 * normalization on ingest, so this is a bandwidth/cardinality optimization,
 * not a trust boundary — but the outputs must match for buckets to merge.
 */

export function normalizePathPattern(path: string | null): string {
  if (!path) return '/unknown';

  return (
    path
      // Remove query strings and fragments
      .split('?')[0]
      .split('#')[0]
      // UUIDs
      .replace(
        /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
        ':id',
      )
      // Long hex IDs (16+ chars)
      .replace(/\/[0-9a-f]{16,}\b/gi, '/:id')
      // Numeric IDs in path segments
      .replace(/\/\d{2,}\b/g, '/:id')
      // Normalize trailing slash
      .replace(/\/$/, '') || '/'
  );
}

/**
 * Collapse an error message into a stable signature for deduplication.
 * Mirrors the server's normalizeErrorType (deploy/src/lib/deploy/baselines.ts).
 */
export function normalizeErrorSignature(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{UUID}')
    .replace(/\b[0-9a-f]{16,}\b/gi, '{ID}')
    .replace(/\b\d{6,}\b/g, '{ID}')
    .replace(/:\d+:\d+/g, ':{LINE}')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}
