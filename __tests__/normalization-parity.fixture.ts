/**
 * Path normalization parity fixture.
 *
 * IMPORTANT: An identical copy of this table lives in the main app at
 * deploy/__tests__/unit/monitoring/path-normalization-parity.test.ts.
 * The SDK's normalizePathPattern and the server's must produce identical
 * output for every case here — if you change one file, change both.
 */

export const NORMALIZATION_FIXTURES: Array<[string | null, string]> = [
  [null, '/unknown'],
  ['', '/unknown'],
  ['/', '/'],
  ['/api/users', '/api/users'],
  ['/api/users/', '/api/users'],
  ['/api/users/123', '/api/users/:id'],
  ['/api/users/9', '/api/users/9'],
  ['/api/orders/550e8400-e29b-41d4-a716-446655440000', '/api/orders/:id'],
  ['/api/sessions/a1b2c3d4e5f6a7b8c9d0', '/api/sessions/:id'],
  ['/api/users/123/orders/456', '/api/users/:id/orders/:id'],
  ['/api/products?page=2&sort=asc', '/api/products'],
  ['/docs#section-3', '/docs'],
  ['/api/v2/items/42?expand=true', '/api/v2/items/:id'],
  ['/blog/2024/my-post', '/blog/:id/my-post'],
];
