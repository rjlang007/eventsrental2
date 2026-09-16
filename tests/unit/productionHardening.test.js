const { sanitizeUploadFilename, containsDestructiveMigration } = require('../../utils/validation');

describe('production hardening helpers', () => {
  test('sanitizeUploadFilename strips traversal and keeps a safe extension', () => {
    const name = sanitizeUploadFilename('../../evil.jsp', 'image/png');
    expect(name).toMatch(/^.+\.png$/);
    expect(name).not.toContain('..');
    expect(name).not.toContain('/');
    expect(name).not.toContain('\\');
  });

  test('containsDestructiveMigration catches drop and truncate statements', () => {
    expect(containsDestructiveMigration('DROP TABLE users;')).toBe(true);
    expect(containsDestructiveMigration('TRUNCATE TABLE audit_log;')).toBe(true);
    expect(containsDestructiveMigration('ALTER TABLE users ADD COLUMN foo TEXT;')).toBe(false);
  });
});
