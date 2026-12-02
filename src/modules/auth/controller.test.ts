import { describe, expect, it } from 'vitest';
import { loginSchema, resetSchema } from './controller.js';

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

describe('admin password reset validation', () => {
  it('accepts passwords containing at least eight characters', () => {
    expect(
      resetSchema.parse({ token: 't'.repeat(32), password: '12345678', mfaCode: '123456' }),
    ).toMatchObject({ password: '12345678' });
  });

  it('rejects passwords shorter than eight characters', () => {
    expect(() =>
      resetSchema.parse({ token: 't'.repeat(32), password: '1234567', mfaCode: '123456' }),
    ).toThrow();
  });
});
