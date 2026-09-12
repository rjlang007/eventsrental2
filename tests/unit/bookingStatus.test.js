'use strict'; // required so the frozen-object mutation test below actually throws
const {
  ALLOWED_FROM,
  VALID_TARGET_STATUSES,
  PAYMENT_ELIGIBLE_STATUSES,
  getAllowedFrom,
  canTransition,
  normalizeBulkBookingIds,
  validateBulkBookingStatusRequest,
} = require('../../utils/bookingStatus');

describe('bookingStatus rules', () => {
  describe('canTransition — allowed paths', () => {
    test('confirmed -> ongoing is allowed', () => {
      expect(canTransition('confirmed', 'ongoing')).toBe(true);
    });

    test('ongoing -> completed is allowed', () => {
      expect(canTransition('ongoing', 'completed')).toBe(true);
    });

    test('confirmed -> cancelled is allowed', () => {
      expect(canTransition('confirmed', 'cancelled')).toBe(true);
    });

    test('ongoing -> cancelled is allowed', () => {
      expect(canTransition('ongoing', 'cancelled')).toBe(true);
    });

    test('confirmed -> no_show is allowed', () => {
      expect(canTransition('confirmed', 'no_show')).toBe(true);
    });
  });

  describe('canTransition — blocked paths (the money-critical guard)', () => {
    // These are the exact scenarios the README's changelog calls out by
    // name: a booking that was never approved by an admin must not be able
    // to reach 'completed' and fire the earnings split.
    test('inquiry -> completed is blocked (never approved)', () => {
      expect(canTransition('inquiry', 'completed')).toBe(false);
    });

    test('pending_review -> completed is blocked (never approved)', () => {
      expect(canTransition('pending_review', 'completed')).toBe(false);
    });

    test('confirmed -> completed is blocked (must pass through ongoing first)', () => {
      expect(canTransition('confirmed', 'completed')).toBe(false);
    });

    test('completed -> completed is blocked (cannot fire the earnings split twice)', () => {
      expect(canTransition('completed', 'completed')).toBe(false);
    });

    test('cancelled -> ongoing is blocked (a cancelled booking cannot resume)', () => {
      expect(canTransition('cancelled', 'ongoing')).toBe(false);
    });

    test('rejected -> ongoing is blocked', () => {
      expect(canTransition('rejected', 'ongoing')).toBe(false);
    });

    test('completed -> cancelled is blocked (cannot cancel a finished, paid-out job)', () => {
      expect(canTransition('completed', 'cancelled')).toBe(false);
    });

    test('ongoing -> no_show is blocked (items already handed over — that is a cancellation, not a no-show)', () => {
      expect(canTransition('ongoing', 'no_show')).toBe(false);
    });

    test('inquiry -> no_show is blocked (never confirmed)', () => {
      expect(canTransition('inquiry', 'no_show')).toBe(false);
    });

    test('unknown target status returns false rather than throwing', () => {
      expect(canTransition('confirmed', 'not_a_real_status')).toBe(false);
    });
  });

  describe('getAllowedFrom', () => {
    test('returns the exact source-status list for each valid target', () => {
      expect(getAllowedFrom('ongoing')).toEqual(['confirmed']);
      expect(getAllowedFrom('completed')).toEqual(['ongoing']);
      expect(getAllowedFrom('cancelled')).toEqual(['confirmed', 'ongoing']);
    });

    test('throws on an unrecognized target status', () => {
      expect(() => getAllowedFrom('bogus')).toThrow(/Unknown target status/);
    });
  });

  describe('a booking can only reach \'confirmed\' via an explicit admin action', () => {
    // routes/bookings.js's generic PATCH /:id/status handler only accepts
    // targets in VALID_TARGET_STATUSES (derived straight from the keys of
    // ALLOWED_FROM). 'confirmed' being absent from that list is what makes
    // it unreachable through that generic, automatable path — the only
    // place status can ever be set to 'confirmed' is PATCH /:id/review,
    // which is requireRole('admin') and requires the row to currently be
    // 'pending_review'. This test pins that invariant so it can't
    // regress silently if ALLOWED_FROM is ever edited.
    test('\'confirmed\' is not a valid transition target at all', () => {
      expect(VALID_TARGET_STATUSES).not.toContain('confirmed');
      expect(ALLOWED_FROM.confirmed).toBeUndefined();
    });

    test('canTransition(..., "confirmed") is false from every status, not just some', () => {
      const allStatuses = ['inquiry', 'pending_review', 'confirmed', 'rejected', 'ongoing', 'completed', 'cancelled'];
      for (const from of allStatuses) {
        expect(canTransition(from, 'confirmed')).toBe(false);
      }
    });

    test('getAllowedFrom("confirmed") throws — there is no valid "from" set because the generic route can never produce it', () => {
      expect(() => getAllowedFrom('confirmed')).toThrow(/Unknown target status/);
    });
  });

  describe('a booking can only reach \'ongoing\' from \'confirmed\', never any other status', () => {
    test('ongoing is only reachable from confirmed', () => {
      expect(getAllowedFrom('ongoing')).toEqual(['confirmed']);
    });

    test('every non-confirmed status is blocked from reaching ongoing', () => {
      const nonConfirmedStatuses = ['inquiry', 'pending_review', 'rejected', 'ongoing', 'completed', 'cancelled'];
      for (const from of nonConfirmedStatuses) {
        expect(canTransition(from, 'ongoing')).toBe(false);
      }
    });
  });

  describe('PAYMENT_ELIGIBLE_STATUSES — payment_status can only become \'paid\' once admin-confirmed', () => {
    // Shared by routes/payments.js (POST /proof) and routes/bookings.js
    // (PATCH /:id/payment) so both enforcement points read the exact same
    // rule. A fresh booking is always 'inquiry', which must never be in
    // this list.
    test('excludes the pre-approval statuses a fresh/awaiting booking can be in', () => {
      expect(PAYMENT_ELIGIBLE_STATUSES).not.toContain('inquiry');
      expect(PAYMENT_ELIGIBLE_STATUSES).not.toContain('pending_review');
    });

    test('excludes terminal statuses that were never approved or are no longer active', () => {
      expect(PAYMENT_ELIGIBLE_STATUSES).not.toContain('rejected');
      expect(PAYMENT_ELIGIBLE_STATUSES).not.toContain('cancelled');
    });

    test('includes confirmed and everything downstream of it in the happy path', () => {
      expect(PAYMENT_ELIGIBLE_STATUSES).toEqual(expect.arrayContaining(['confirmed', 'ongoing', 'completed']));
    });

    test('is frozen', () => {
      expect(() => {
        PAYMENT_ELIGIBLE_STATUSES.push('inquiry');
      }).toThrow();
    });
  });

  describe('bulk-status validation helpers', () => {
    test('normalizeBulkBookingIds keeps only valid positive integer ids and rejects empty input', () => {
      expect(normalizeBulkBookingIds(['1', '2', 'abc', '0', '-5', 7, null, undefined, '9'])).toEqual([1, 2, 7, 9]);
      expect(() => normalizeBulkBookingIds([])).toThrow(/At least one booking id/i);
      expect(() => normalizeBulkBookingIds(['abc'])).toThrow(/At least one booking id/i);
    });

    test('validateBulkBookingStatusRequest accepts a supported target and normalizes the list', () => {
      expect(validateBulkBookingStatusRequest(['3', '4', 'oops'], 'cancelled')).toEqual({ ids: [3, 4], status: 'cancelled' });
      expect(() => validateBulkBookingStatusRequest(['3'], 'confirmed')).toThrow(/must be one of/i);
    });
  });

  describe('shape / immutability guarantees', () => {
    test('VALID_TARGET_STATUSES matches the keys of ALLOWED_FROM exactly', () => {
      // VALID_TARGET_STATUSES is frozen, so sort a copy rather than sorting
      // the exported array in place.
      expect([...VALID_TARGET_STATUSES].sort()).toEqual(Object.keys(ALLOWED_FROM).sort());
    });

    test('ALLOWED_FROM cannot be mutated at runtime (frozen)', () => {
      expect(() => {
        ALLOWED_FROM.completed = ['inquiry'];
      }).toThrow();
      expect(ALLOWED_FROM.completed).toEqual(['ongoing']);
    });

    test('individual transition arrays are frozen too', () => {
      expect(() => {
        ALLOWED_FROM.completed.push('confirmed');
      }).toThrow();
    });
  });
});
