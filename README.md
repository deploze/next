# @deploze/next

[Deploze](https://deploze.com) watches your deploys and tells you, within minutes, whether they're healthy — by combining AI code-diff analysis with real runtime data and alerting you in Slack/email before your users notice a problem.

## Install

```bash
npm i @deploze/next
```

Set your ingest key ([generate one](https://app.deploze.com) in your repository's Settings → Data source):

```bash
# .env
DEPLOZE_INGEST_KEY=dpi_...
```

Register the Deploze span processor in `instrumentation.ts` (project root or `src/`):

```ts
import { registerDeploze } from '@deploze/next';

export function register() {
  return registerDeploze();
}
```

That's it. Next.js emits a span for every request, and Deploze records request count, status, latency, and error samples for every route automatically — no per-route code.

> **Local dev is skipped by default.** If `NODE_ENV=development` (e.g. `next dev`), the collector is a no-op even with an ingest key set — this avoids local traffic getting attributed to whatever deploy is currently monitored in production. Set `DEPLOZE_ENABLE_DEV=1` to force it on for local testing.

## Which commit is running

The SDK tells Deploze which commit the running build came from, so traffic from an old instance isn't judged as the new deploy, and, on hosts Deploze can't ask for deploy status (Railway, Render, Fly, your own server), so monitoring starts when the new build first reports in. On Vercel this works with no setup. On other hosts, set `DEPLOZE_GIT_SHA` to the commit at build or deploy time, e.g. from `$GITHUB_SHA` or `$CI_COMMIT_SHA` (otherwise the SDK reads `.git` at install, which CI caches and Docker builds often get wrong):

```bash
DEPLOZE_GIT_SHA=$GITHUB_SHA
```

## Fallbacks (when you can't run OpenTelemetry)

**Error-only** — captures failures but not request volume or latency:

```ts
export { register, onRequestError } from '@deploze/next';
```

**Manual capture** — wrap route handlers, or record from middleware / a custom server:

```ts
import { withDeploze } from '@deploze/next';
export const GET = withDeploze(async (req) => { /* your handler */ });

// or, in middleware / custom servers:
import { trackRequest } from '@deploze/next';
trackRequest({ path: '/api/users/42', status: 200, durationMs: 87 });
```

## What the SDK sends

Aggregates only, once per flush:

- Per route and minute: request count, 5xx and 4xx counts, average and p95 latency.
- The route: Next's route template where available (`/blog/:slug`), otherwise the request path with the query string removed and ID-like segments (UUIDs, long hex, numbers) replaced by `:id`.
- For 5xx responses: the error message, truncated to 1,000 characters. Keep personal data out of error messages — they are sent as written.

Not sent: query strings, headers, cookies, bodies, IP addresses, or anything identifying a visitor.

## Health checks

Separately from the SDK, Deploze requests the pages changed in each deploy to confirm they load. Those requests use the user agent `Deploze-SyntheticMonitor/1.0`. Handlers wrapped with `withDeploze()` leave them out of your metrics. Automatic capture (`registerDeploze()`) can't: Next.js doesn't pass the user agent to it, so they are recorded like any request, and Deploze subtracts the requests it sent itself before treating your traffic as visitors. If you run a firewall or bot protection, allow that user agent.

Dynamic routes (`/blog/[slug]`) are checked through a URL from your site's `/sitemap.xml` — never through paths the SDK observed. See [Get your pages covered by health checks](https://app.deploze.com/docs/guides#health-checks).

## Links

- [Deploze docs](https://app.deploze.com/docs/integrations)
- [Source](https://github.com/deploze/next) · [Ingest protocol](https://github.com/deploze/next/blob/main/PROTOCOL.md)
- [Issues / support](mailto:support@deploze.com)
