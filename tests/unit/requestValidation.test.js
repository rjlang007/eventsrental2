const { parsePositiveInteger, normalizeBearerToken, isValidEmail } = require('../../utils/validation');

describe('request validation helpers', () => {
  test('parsePositiveInteger accepts positive integer strings and rejects invalid ones', () => {
    expect(parsePositiveInteger('42')).toBe(42);
    expect(parsePositiveInteger('0')).toBeNull();
    expect(parsePositiveInteger('abc')).toBeNull();
  });

  test('normalizeBearerToken trims and strips the bearer prefix', () => {
    expect(normalizeBearerToken('Bearer abc123')).toBe('abc123');
    expect(normalizeBearerToken('  abc123  ')).toBe('abc123');
    expect(normalizeBearerToken('')).toBeNull();
  });

  test('isValidEmail rejects malformed addresses', () => {
    expect(isValidEmail('user@example.com')).toBe(true);
    expect(isValidEmail('not-an-email')).toBe(false);
  });
});
