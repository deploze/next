import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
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
    // `npm install` in a git checkout of this package runs its own
    // postinstall, which writes .build-id.json at the package root. Move it
    // aside so this exercises the "nothing resolved" path.
    const generated = path.join(__dirname, '..', '.build-id.json');
    const aside = `${generated}.test-aside`;
    const existed = fs.existsSync(generated);
    if (existed) fs.renameSync(generated, aside);
    try {
      expect(await getBuildId()).toBeNull();
    } finally {
      if (existed) fs.renameSync(aside, generated);
    }
  });
});
