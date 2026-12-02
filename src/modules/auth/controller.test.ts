import { describe, expect, it } from 'vitest';
import { loginSchema } from './controller.js';

describe('admin login request validation', () => {
  it('accepts a non-empty legacy password shorter than the current reset policy', () => {
    expect(
      loginSchema.parse({ email: 'admin@pepsa.co', password: 'legacy-pass' }),
    ).toEqual({ email: 'admin@pepsa.co', password: 'legacy-pass' });
  });

  it('rejects an empty password', () => {
    expect(() => loginSchema.parse({ email: 'admin@pepsa.co', password: '' })).toThrow();
  });
});
