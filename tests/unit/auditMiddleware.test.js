const { shouldSkip } = require('../../middleware/audit');

describe('audit middleware safety filters', () => {
  test('skips health and static asset requests', () => {
    expect(shouldSkip('/health')).toBe(true);
    expect(shouldSkip('/admin.css')).toBe(true);
    expect(shouldSkip('/public/app.js')).toBe(true);
  });

  test('keeps API audit events visible for business review', () => {
    expect(shouldSkip('/audit-log')).toBe(false);
    expect(shouldSkip('/bookings/42/review')).toBe(false);
  });
});
