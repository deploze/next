import { describe, it, expect } from 'vitest';
import { normalizePathPattern, normalizeErrorSignature } from '../src/core/normalize';
import { NORMALIZATION_FIXTURES } from './normalization-parity.fixture';

describe('normalizePathPattern (parity with server)', () => {
  it.each(NORMALIZATION_FIXTURES)('normalizes %s → %s', (input, expected) => {
    expect(normalizePathPattern(input)).toBe(expected);
  });
});

describe('normalizeErrorSignature', () => {
  it('collapses UUIDs, IDs, and line numbers', () => {
    expect(
      normalizeErrorSignature(
        'Error fetching user 550e8400-e29b-41d4-a716-446655440000 at app.js:42:13',
      ),
    ).toBe('Error fetching user {UUID} at app.js:{LINE}');
  });

  it('normalizes whitespace and truncates', () => {
    expect(normalizeErrorSignature('  too   many\n spaces ')).toBe('too many spaces');
    expect(normalizeErrorSignature('x'.repeat(500)).length).toBe(200);
  });

  it('produces identical signatures for messages differing only by IDs', () => {
    const a = normalizeErrorSignature('Timeout for order 1234567');
    const b = normalizeErrorSignature('Timeout for order 9876543');
    expect(a).toBe(b);
  });
});
