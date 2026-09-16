const { validateRequiredEnv, getCorsOriginConfig } = require('../../utils/env');

describe('runtime env validation', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  test('validateRequiredEnv rejects missing required values', () => {
    delete process.env.JWT_SECRET;
    delete process.env.DATABASE_URL;

    expect(() => validateRequiredEnv(['JWT_SECRET', 'DATABASE_URL'])).toThrow(/JWT_SECRET/);
  });

  test('getCorsOriginConfig is strict in production when unset', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CORS_ORIGIN;

    expect(getCorsOriginConfig()).toBe(false);
  });

  test('getCorsOriginConfig parses comma-separated origins', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGIN = 'https://app.example.com, https://admin.example.com';

    expect(getCorsOriginConfig()).toEqual(['https://app.example.com', 'https://admin.example.com']);
  });
});
