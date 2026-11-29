/**
 * Best-effort build identity (git commit SHA) for deploy attribution.
 *
 * Resolution order (first match wins):
 *  1. `DEPLOZE_GIT_SHA` — explicit, user-set (e.g. `$GITHUB_SHA` / `$CI_COMMIT_SHA`
 *     wired into the deploy env). Always trusted over auto-detection.
 *  2. `VERCEL_GIT_COMMIT_SHA` — free on Vercel, no setup required.
 *  3. `.build-id.json` written by this package's postinstall script at
 *     `npm install` time (best effort — see postinstall.cjs for caveats
 *     around dependency caching and missing `.git`).
 *
 * Never throws — a missing/unreadable value just means no identity is sent.
 *
 * IMPORTANT — Edge safety: Next.js bundles this module for the Edge runtime
 * too (any app with edge middleware compiles `instrumentation.ts` for both
 * runtimes), and Edge has no Node builtins. It's not enough to dodge the
 * *build* error (e.g. via `webpackIgnore`) — Vercel's Edge Function
 * packager separately scans the compiled bundle *text* for `fs`/`path`/`url`
 * specifiers and refuses to deploy if it finds them, even if the code
 * calling them is unreachable at runtime.
 *
 * The fix is to gate the dynamic imports behind
 * `process.env.NEXT_RUNTIME !== 'edge'`. Next.js's webpack config replaces
 * `process.env.NEXT_RUNTIME` with a literal string per compile target via
 * `DefinePlugin`, and webpack's `ConstPlugin` then eliminates the resulting
 * dead `if` branch — including the dynamic imports inside it — during the
 * dependency-collection ("make") phase, *before* module resolution runs.
 * So for the Edge compile pass the import specifiers never make it into the
 * output at all. (Do NOT add `webpackIgnore` here — that suppresses the
 * resolution error but leaves the specifier text in the bundle, which is
 * exactly what trips Vercel's Edge Function scanner.)
 */

function getEnv(name: string): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (globalThis as any).process?.env?.[name];
  } catch {
    return undefined;
  }
}

async function readGeneratedBuildId(): Promise<string | null> {
  // Statically eliminated (see file header) when Next.js compiles this for
  // the Edge runtime — must stay a literal `!== 'edge'` check on this exact
  // env var for that dead-code elimination to kick in.
  if (process.env.NEXT_RUNTIME !== 'edge') {
    try {
      const fs = await import('node:fs');
      const path = await import('node:path');
      const { fileURLToPath } = await import('node:url');

      const dir = getModuleDir(path, fileURLToPath);
      // Written next to package.json; dist/index.js and dist/core/index.js
      // sit at different depths, so probe both plausible locations.
      const candidates = [
        path.join(dir, '.build-id.json'),
        path.join(dir, '..', '.build-id.json'),
        path.join(dir, '..', '..', '.build-id.json'),
      ];

      for (const candidate of candidates) {
        try {
          if (!fs.existsSync(candidate)) continue;
          const raw = JSON.parse(fs.readFileSync(candidate, 'utf8'));
          return typeof raw?.sha === 'string' && raw.sha ? raw.sha : null;
        } catch {
          return null;
        }
      }
    } catch {
      // Non-Node environment that doesn't set NEXT_RUNTIME (e.g. a Node-like
      // runtime lacking these builtins) — fall through to null below.
    }
  }
  return null;
}

/** Directory of this module — works whether tsup emits CJS or ESM output. */
function getModuleDir(
  path: typeof import('node:path'),
  fileURLToPath: (url: string | URL) => string,
): string {
  try {
    // esbuild rewrites `import.meta.url` for CJS output too, so this works
    // in both dist/*.cjs and dist/*.js builds.
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    const dir = (globalThis as { __dirname?: string }).__dirname;
    return typeof dir !== 'undefined' ? dir : process.cwd();
  }
}

export async function getBuildId(): Promise<string | null> {
  return (
    getEnv('DEPLOZE_GIT_SHA') || getEnv('VERCEL_GIT_COMMIT_SHA') || (await readGeneratedBuildId()) || null
  );
}
