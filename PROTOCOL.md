# Deploze Ingest Protocol

Wire contract for `POST /api/ingest`. Any Deploze SDK — JavaScript today, Python/Go/etc. later — speaks this protocol. You can implement a new SDK against this document alone; you do not need to read the TypeScript sources.

## Endpoint

| | |
|---|---|
| URL | `https://app.deploze.com/api/ingest` (override with `DEPLOZE_INGEST_URL`) |
| Method | `POST` |
| Auth | `Authorization: Bearer dpi_...` (repo-scoped ingest key) |
| Content-Type | `application/json` |
| Rate limit | 30 requests / minute / repository |

## Transport contract

- **Fire-and-forget.** Network errors, timeouts, and non-2xx responses MUST be swallowed. A monitoring SDK must never crash the host app.
- **Timeout.** Bound each flush attempt to ~3 seconds; abort and drop on expiry.
- **Retry only what was refused.** A `429`, `500` or `503` means the server stored nothing: keep the payload, merge it into the next flush, and wait at least one flush interval, or `Retry-After` seconds when that is longer. Drop kept buckets older than 15 minutes. Any other failure (network error, timeout, other status) drops the payload: the server may have stored it, and it adds counts, so a re-send would count it twice.
- **Keepalive.** Prefer `keepalive: true` (or the language equivalent) so the request can outlive a short-lived serverless invocation.

## Headers

| Header | Required | Notes |
|---|---|---|
| `Authorization` | yes | `Bearer dpi_...` (repo-scoped ingest key). |
| `Content-Type` | yes | `application/json`. |
| `User-Agent` | SHOULD | `<package-name>/<version>` (e.g. `@deploze/next/0.1.0`). Lets the server see which SDK release a repository is actually running. |
| `X-Deploze-Git-Sha` | SHOULD | The commit SHA the running instance was built from, if the SDK can resolve one (see [Build identity](#build-identity) below). Omit entirely if unresolved — do not send an empty/placeholder value. |

## Request schema

```json
{
  "schema_version": 1,
  "stats": [
    {
      "path": "/api/users/:id",
      "minute": "2026-07-05T12:00:00.000Z",
      "total_requests": 42,
      "error_count": 2,
      "client_error_count": 1,
      "avg_latency_ms": 87,
      "p95_latency_ms": 210
    }
  ],
  "errors": [
    {
      "path": "/api/users/:id",
      "error_pattern": "Timeout for order {ID}",
      "sample_message": "Timeout for order 1234567",
      "count": 2
    }
  ]
}
```

`minute` in this example is illustrative. Send the current minute in UTC: the
endpoint drops rows whose timestamp is too old or in the future.

### Fields

| Field | Required | Notes |
|---|---|---|
| `schema_version` | no (default `1`) | Bump only for incompatible wire-shape changes. The server rejects unknown versions. |
| `stats` | yes\* | Pre-aggregated per-(minute, path) counters. |
| `errors` | yes\* | Deduplicated 5xx error samples. |
| `stats[].path` | yes | Route pattern (see normalization below). |
| `stats[].minute` | yes | ISO-8601 timestamp floored to the minute. Rejected if >10 min off server clock. |
| `stats[].total_requests` | yes | Non-negative integer. |
| `stats[].error_count` | yes | 5xx count. |
| `stats[].client_error_count` | yes | 4xx count. |
| `stats[].avg_latency_ms` | no | Mean latency over the bucket. |
| `stats[].p95_latency_ms` | no | Approximate p95 via reservoir sampling. |
| `errors[].path` | yes | Same path pattern as the matching stat. |
| `errors[].error_pattern` | yes | Normalized signature (max 200 chars after server clamp). |
| `errors[].sample_message` | no | Raw sample (max 1000 chars). |
| `errors[].count` | no (default 1) | Occurrences of this signature in the flush window. |

\* At least one of `stats` or `errors` must be non-empty.

### Server caps (enforced regardless of client)

- Max body size: 256 KB
- Max `stats` rows accepted: **200**
- Max `errors` rows accepted: **10**

## Client-side bucketing (recommended)

SDKs SHOULD pre-aggregate so payload size scales with the number of active routes, not request volume:

1. Bucket by `(minute, normalized_path)`.
2. Keep counters: `total_requests`, `error_count` (5xx), `client_error_count` (4xx).
3. Latency: running sum + count for avg; a reservoir of ≤200 samples for p95.
4. Cap at **200** distinct buckets and **10** deduplicated error samples per flush; drop excess rather than grow unbounded.
5. Flush every **~30 seconds**, and **at most once per interval**. On serverless, where the timer may not run, flush from a request-lifecycle hook, but only when a flush is due: one flush per request would hit the rate limit on any real traffic. The first flush of a new instance may go out at once.

These caps are the SDK defaults. The server may override them via remote config (below).

## Path & error normalization

Client-side normalization is a **bandwidth/cardinality optimization**, not a trust boundary. The server always re-derives path patterns authoritatively, so imperfect client parity is not a correctness failure — only a possible extra bucket or two before the server merges them.

### Path (`SHOULD`)

1. Strip query string and fragment.
2. Replace UUIDs (`8-4-4-4-12` hex) with `:id`.
3. Replace `/` + 16+ hex characters with `/:id`.
4. Replace `/` + 2+ digit segments with `/:id`.
5. Strip a trailing `/` (empty result → `/`).
6. Null/empty → `/unknown`.

Framework-specific route templates (e.g. Next.js `/users/[id]`) MAY be mapped to `:param` form before the rules above.

### Error signature (`SHOULD`)

1. Replace UUIDs with `{UUID}`.
2. Replace 16+ hex tokens with `{ID}`.
3. Replace 6+ digit numbers with `{ID}`.
4. Replace `:line:col` with `:{LINE}`.
5. Collapse whitespace; trim; slice to 200 chars.

## Response schema

```json
{
  "received": 2,
  "errors_received": 1,
  "deploy_id": "uuid-or-null",
  "upserted": 2,
  "config": {
    "flush_interval_ms": 30000,
    "max_buckets": 200,
    "max_error_samples": 10
  }
}
```

| Field | Notes |
|---|---|
| `received` | Valid stats rows accepted. |
| `errors_received` | Valid error samples accepted. |
| `deploy_id` | Active monitored deploy, or `null` (ambient/baseline attribution). |
| `upserted` | Rows written (may equal `received`). |
| `config` | Optional remote-config object (see below). |

## Remote config

On a successful flush, the response MAY include a `config` object. SDKs:

- **SHOULD** apply recognized fields on the next cycle (restart the flush timer if `flush_interval_ms` changes; use new caps for subsequent `record()` calls).
- **MUST** tolerate a missing, partial, or unknown `config` and keep current defaults.
- **MUST** clamp absurd values (the reference JS transport only accepts `flush_interval_ms` in `[1000, 600000]`, `max_buckets` in `[1, 10000]`, `max_error_samples` in `[1, 1000]`).

| Key | Meaning | Default |
|---|---|---|
| `flush_interval_ms` | Client flush timer | `30000` |
| `max_buckets` | Max in-memory (minute, path) buckets | `200` |
| `max_error_samples` | Max deduplicated error samples per flush | `10` |

Today these echo the server's static caps. Per-repository overrides can be added server-side later without an SDK version bump — that is the point of this channel.

## Attribution

The server attributes rows to the repository's active deploy when one is in `analyzing` or `extended_monitoring`; otherwise rows are ambient (`deploy_id = null`). A deploy's pre-deploy baseline reads both: every row before it went live that is not attributed to it. Clients do not choose attribution.

That default is time-based (whichever deploy is currently "active" gets the traffic). When the client sends `X-Deploze-Git-Sha` (below), the commit decides instead:

- It matches the active deploy: rows are attributed to it, and the deploy is marked as confirmed (`sdk_reported_git_sha` = its own commit).
- It matches a newer deploy whose build has not been marked live yet: rows are attributed to that deploy, not to the outgoing one and not to the baseline.
- It matches neither, and the active deploy is confirmed: the rows came from another build (a stale instance of an older deploy, or a preview build sharing the ingest key). They are stored under the deploy with that commit, or as ambient rows when there is none, and `sdk_git_sha_mismatch_at` is set on the active deploy.
- It matches neither, and the active deploy is not confirmed: the rows are still attributed to the active deploy, with the mismatch recorded. A client that resolves a stale commit (see the caveats below) never confirms a deploy, so it keeps time-based attribution instead of losing its data.

## Build identity

SDKs SHOULD resolve a commit SHA to send as `X-Deploze-Git-Sha`, in priority order:

1. An explicit env var the user wires into their deploy (reference implementation: `DEPLOZE_GIT_SHA`, e.g. set from `$GITHUB_SHA` / `$CI_COMMIT_SHA` in CI). Always trusted over auto-detection.
2. A platform-injected variable, if the host provides one for free (e.g. Vercel's `VERCEL_GIT_COMMIT_SHA`).
3. Best-effort auto-detection at install/build time (the reference JS SDK reads `.git/HEAD` via an `npm postinstall` script and caches the result for runtime to read). This layer is inherently unreliable — see caveats below — and MUST be the lowest-priority source.

**Known unreliability of auto-detection (layer 3):** dependency-caching CI (restores `node_modules` without rerunning install when the lockfile is unchanged) can leave a stale SHA from a previous commit, and `.git` is commonly excluded from Docker build contexts entirely. Treat this layer as "better than nothing," not authoritative — it exists so hosts other than Vercel get *some* signal without requiring manual setup.

## Schema versioning

- Current version: **`1`**.
- Clients SHOULD send `schema_version: 1`. Older clients that omit it are treated as v1.
- Incompatible wire changes require a new integer version; the server will reject unsupported versions with `400`.
