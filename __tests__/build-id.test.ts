import { describe, it, expect, afterEach } from 'vitest';
import { getBuildId } from '../src/core/build-id';

const ENV_KEYS = ['DEPLOZE_GIT_SHA', 'VERCEL_GIT_COMMIT_SHA'] as const;

describe('getBuildId', () => {
  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
  });

  it('prefers DEPLOZE_GIT_SHA over VERCEL_GIT_COMMIT_SHA', async () => {
    process.env.DEPLOZE_GIT_SHA = 'explicit-sha';
    process.env.VERCEL_GIT_COMMIT_SHA = 'vercel-sha';
    expect(await getBuildId()).toBe('explicit-sha');
  });

  it('falls back to VERCEL_GIT_COMMIT_SHA when explicit env is unset', async () => {
    process.env.VERCEL_GIT_COMMIT_SHA = 'vercel-sha';
    expect(await getBuildId()).toBe('vercel-sha');
  });

  it('returns null when no env var is set and no generated file exists', async () => {
    // In the test environment there is no .build-id.json next to dist/,
    // so this exercises the "nothing resolved" path.
    expect(await getBuildId()).toBeNull();
  });
});
