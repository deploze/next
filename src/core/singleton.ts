/**
 * Shared collector singleton.
 *
 * Both the instrumentation hooks (index.ts) and the OpenTelemetry span
 * processor (otel.ts) must feed the SAME in-memory collector so counts
 * merge into one set of per-route buckets. This module owns that instance.
 */

import { createCollector, type Collector } from './collector';

let collector: Collector | null = null;

export function getCollector(): Collector {
  if (!collector) {
    collector = createCollector();
  }
  return collector;
}

/**
 * On serverless, the interval timer may never fire before the instance is
 * frozen — piggyback a deferred flush on request lifecycles when Next's
 * `after()` is available (Next 15+); otherwise rely on the interval.
 *
 * Only when a flush is due (once per flush interval): called on every
 * request, an unthrottled flush would send one ingest request per request
 * and run into the server's rate limit on any real traffic.
 */
export function scheduleFlush(): void {
  if (!getCollector().isFlushDue()) return;
  // Dynamic specifier keeps TS from requiring next as a dependency —
  // next is an optional peer; absence is handled by the catch.
  const specifier = 'next/server';
  void import(/* @vite-ignore */ specifier)
    .then((mod: { after?: (task: () => Promise<void>) => void }) => {
      if (typeof mod.after === 'function') {
        mod.after(() => getCollector().flushIfDue());
      }
    })
    .catch(() => {
      // next/server unavailable (tests, custom servers) — interval handles it
    });
}
