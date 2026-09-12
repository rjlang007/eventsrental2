const { requireRole, requireSelfOrAdmin } = require('../../middleware/auth');

describe('auth role checks', () => {
  test('superadmin is treated as admin for admin-only access', () => {
    const req = { user: { role: 'superadmin' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    requireRole('admin')(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  test('superadmin is treated as admin for self-or-admin checks', () => {
    const req = {
      user: { role: 'superadmin' },
      params: { id: '42' },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    requireSelfOrAdmin('id')(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
