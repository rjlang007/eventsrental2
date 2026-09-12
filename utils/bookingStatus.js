'use strict';
// Booking status lifecycle (Section D):
//   inquiry -> pending_review -> confirmed/rejected -> ongoing -> completed/cancelled
//
// Pulled out of routes/bookings.js so the transition rules are unit-testable
// in isolation, without spinning up Express or Postgres. This is the one
// rulebook both the route handler and the test suite read from — if the
// rules ever change, they change in exactly one place.
//
// ALLOWED_FROM[target] = the set of statuses a booking is allowed to move
// FROM in order to reach `target`. A booking that was never approved
// (status = 'inquiry' or 'pending_review') can never reach 'completed'
// directly — it has to pass through 'confirmed' and 'ongoing' first. This
// is what stops a booking from firing the earnings split twice or being
// marked complete without ever being approved.
const ALLOWED_FROM = Object.freeze({
  ongoing: Object.freeze(['confirmed']),
  completed: Object.freeze(['ongoing']),
  cancelled: Object.freeze(['confirmed', 'ongoing']),
  // A confirmed customer simply never showed up for pickup/delivery, or
  // never answered on the day. Kept separate from 'cancelled' (which is
  // an admin/customer-initiated cancellation) so reporting can tell the
  // two apart, and because it carries its own fee rate — see
  // business_settings.no_show_fee_percent and routes/bookings.js.
  no_show: Object.freeze(['confirmed']),
});

const VALID_TARGET_STATUSES = Object.freeze(Object.keys(ALLOWED_FROM));

// A booking's payment_status may only become 'paid' once an admin has
// confirmed it — never while it's still 'inquiry' or 'pending_review'
// (customer requesting/awaiting review) and never once it's been
// 'rejected'/'cancelled'. 'confirmed' and everything downstream of it in
// the happy path (ongoing, completed) are eligible. This is read by both
// routes/payments.js (POST /proof) and routes/bookings.js (PATCH
// /:id/payment) so the rule can't drift between the two enforcement
// points — see db/migrations for the matching DB-level CHECK constraint.
const PAYMENT_ELIGIBLE_STATUSES = Object.freeze(['confirmed', 'ongoing', 'completed']);

/**
 * @param {string} target - the status being requested (e.g. 'completed')
 * @returns {string[]} the statuses a booking must currently be in to reach `target`
 * @throws if `target` isn't a recognized transition target
 */
function getAllowedFrom(target) {
  if (!ALLOWED_FROM[target]) {
    throw new Error(`Unknown target status '${target}'. Expected one of: ${VALID_TARGET_STATUSES.join(', ')}`);
  }
  return ALLOWED_FROM[target];
}

/**
 * @param {string} currentStatus - the booking's status right now
 * @param {string} target - the status being requested
 * @returns {boolean} whether that transition is allowed
 */
function canTransition(currentStatus, target) {
  if (!ALLOWED_FROM[target]) return false;
  return ALLOWED_FROM[target].includes(currentStatus);
}

function normalizeBulkBookingIds(rawIds) {
  const ids = Array.isArray(rawIds) ? rawIds : [rawIds];
  const normalized = [...new Set(ids
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0))];

  if (!normalized.length) {
    throw new Error('At least one booking id is required.');
  }

  return normalized;
}

function validateBulkBookingStatusRequest(rawIds, status) {
  if (!VALID_TARGET_STATUSES.includes(status)) {
    throw new Error(`status must be one of ${VALID_TARGET_STATUSES.join(', ')}`);
  }

  return {
    ids: normalizeBulkBookingIds(rawIds),
    status,
  };
}

module.exports = {
  ALLOWED_FROM,
  VALID_TARGET_STATUSES,
  PAYMENT_ELIGIBLE_STATUSES,
  getAllowedFrom,
  canTransition,
  normalizeBulkBookingIds,
  validateBulkBookingStatusRequest,
};
