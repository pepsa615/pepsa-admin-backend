import { describe, expect, it } from 'vitest';
import { classifyProduction, normalizeEmail, normalizePhone, parseCsv, project, validate } from './legacy-migration.mjs';

describe('legacy migration validation', () => {
  it('normalizes Nigerian phones without exposing source formatting', () => {
    expect(normalizePhone('0803 123 4567')).toBe('+2348031234567');
    expect(normalizePhone('8031234567')).toBe('+2348031234567');
    expect(normalizePhone('bad')).toBeNull();
  });
  it('normalizes valid email and rejects malformed values', () => {
    expect(normalizeEmail(' USER@Example.COM ')).toBe('user@example.com');
    expect(normalizeEmail('missing-domain')).toBeNull();
  });
  it('quarantines duplicate customer identities and missing DOB', () => {
    const source = 'name,email,phone,gender,dob,Account_Name,admin\nA,a@e.com,8031234567,male,,A,x\nB,a@e.com,8041234567,female,01/01/1990,B,x\n';
    const rows = parseCsv(source).map((row) => project('customer', row));
    const result = validate('customer', rows);
    expect(result[0].reasons).toContain('INVALID_OR_MISSING_DOB');
    expect(result.every((row) => row.reasons.includes('DUPLICATE_SOURCE_EMAIL'))).toBe(true);
  });
  it('separates safe merges from cross-identity ambiguity', () => {
    const records = [
      { disposition: 'READY', sourceRow: 2, email: 'a@e.com', phone: '+2348011111111' },
      { disposition: 'READY', sourceRow: 3, email: 'b@e.com', phone: '+2348022222222' },
    ];
    expect(classifyProduction(records, [
      'one\ta@e.com\t08011111111',
      'two\tb@e.com\t08033333333',
      'three\tx@e.com\t08022222222',
    ])).toEqual({
      new: 0, merge: 1, ambiguous: 1, quarantined: 0, ambiguousRows: [3],
    });
  });
});
