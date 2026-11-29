#!/usr/bin/env node
/**
 * Best-effort build-identity capture, run by npm at install time.
 *
 * Walks up from this package's install location to find the host project's
 * `.git` dir and records HEAD's commit SHA into `.build-id.json` next to
 * this script, which `src/core/build-id.ts` reads at runtime as a fallback
 * identity signal for deploy attribution.
 *
 * Known limitations (by design — this is a fallback, not the primary
 * signal; DEPLOZE_GIT_SHA/VERCEL_GIT_COMMIT_SHA take priority):
 *  - If CI restores a cached `node_modules` and skips reinstall (lockfile
 *    unchanged), this script never reruns and the SHA can go stale.
 *  - `.git` is commonly excluded from Docker build contexts via
 *    .dockerignore, in which case no SHA is captured at all.
 *  - Must never throw / block `npm install` — failures are swallowed.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function findGitDir(startDir) {
  let dir = startDir;
  for (let i = 0; i < 12; i++) {
    const candidate = path.join(dir, '.git');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function readHeadSha(gitDir) {
  const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();

  if (/^[0-9a-f]{40}$/i.test(head)) return head; // detached HEAD

  const match = head.match(/^ref:\s*(.+)$/);
  if (!match) return null;
  const ref = match[1].trim();

  const refPath = path.join(gitDir, ref);
  if (fs.existsSync(refPath)) return fs.readFileSync(refPath, 'utf8').trim();

  const packedRefsPath = path.join(gitDir, 'packed-refs');
  if (fs.existsSync(packedRefsPath)) {
    const line = fs
      .readFileSync(packedRefsPath, 'utf8')
      .split('\n')
      .find((l) => l.endsWith(' ' + ref));
    if (line) return line.split(' ')[0];
  }

  return null;
}

try {
  const gitDir = findGitDir(__dirname);
  const sha = gitDir ? readHeadSha(gitDir) : null;
  fs.writeFileSync(
    path.join(__dirname, '.build-id.json'),
    JSON.stringify({ sha: sha ?? null, generatedAt: new Date().toISOString() }),
  );
} catch {
  // Best effort only — never fail the install over this.
}
