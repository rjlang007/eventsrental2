// Notification trigger layer — decides WHEN to notify and WHAT to say,
// delegates the actual sending to your existing services/notify.js.
//
// IMPORTANT: I don't have your real notify.js in front of me, so the calls
// below assume the interface implied by your .env.example comments:
//   sendSms(to, message)              <- confirmed by .env.example's comment
//   sendEmail(to, subject, body)      <- reasonable guess, NOT confirmed
// If your actual exports differ (different arg order, object param instead
// of positional, etc.), adjust the two require'd calls below — the trigger
// logic (when to fire, what text to send) doesn't need to change either way.
// Paste your real notify.js and I'll wire this exactly instead of guessing.

const pool = require('../db/pool');
const { sendEmail, sendSms } = require('../services/notify'); // <- adjust if your real exports differ

async function getBookingWithCustomer(bookingId) {
  const { rows } = await pool.query(
    `SELECT b.*, c.name AS customer_name, COALESCE(c.email, u.email) AS customer_email, c.contact_number AS customer_phone
     FROM bookings b JOIN customers c ON c.id = b.customer_id
     LEFT JOIN users u ON u.linked_customer_id = c.id AND u.deleted_at IS NULL
     WHERE b.id = $1`,
    [bookingId]
  );
  return rows[0] || null;
}

async function notifySafely(fn, label) {
  // Never let a notification failure break the calling business logic
  // (e.g. a booking confirmation should still succeed even if SMS is down).
  try {
    await fn();
  } catch (err) {
    console.error(`Notification failed (${label}):`, err.message);
  }
}

/**
 * Call this wherever a booking's status changes (admin approve/reject,
 * status moves to ongoing/completed, etc.) — e.g. in routes/bookings.js
 * right after the UPDATE bookings SET status = ... succeeds.
 */
async function notifyBookingStatusChange(bookingId, newStatus) {
  const booking = await getBookingWithCustomer(bookingId);
  if (!booking) return;

  const messages = {
    confirmed: {
      subject: `Booking Confirmed — Ref #${booking.id}`,
      body: `Hi ${booking.customer_name}, your booking for ${booking.event_date} is confirmed! We'll see you then.`,
    },
    rejected: {
      subject: `Booking Update — Ref #${booking.id}`,
      body: `Hi ${booking.customer_name}, unfortunately we're unable to accommodate your booking for ${booking.event_date}. ${booking.review_notes ? `Reason: ${booking.review_notes}` : ''}`,
    },
    ongoing: {
      subject: `Your Rental Is Underway — Ref #${booking.id}`,
      body: `Hi ${booking.customer_name}, your items are out for your event today. Enjoy!`,
    },
    completed: {
      subject: `Thanks for Renting With Us — Ref #${booking.id}`,
      body: `Hi ${booking.customer_name}, thanks for booking with us! We'd love to hear how it went — leave a review anytime.`,
    },
    cancelled: {
      subject: `Booking Cancelled — Ref #${booking.id}`,
      body: Number(booking.cancellation_fee_amount || 0) > 0
        ? `Hi ${booking.customer_name}, your booking for ${booking.event_date} has been cancelled. As it fell within our cancellation window, a fee of ₱${booking.cancellation_fee_amount} was kept from your deposit; the remainder (if any) will be handled per our refund policy.`
        : `Hi ${booking.customer_name}, your booking for ${booking.event_date} has been cancelled. Since this was done ahead of our cancellation cutoff, your deposit qualifies for a full refund.`,
    },
    no_show: {
      subject: `Missed Booking — Ref #${booking.id}`,
      body: Number(booking.cancellation_fee_amount || 0) > 0
        ? `Hi ${booking.customer_name}, we marked your booking for ${booking.event_date} as a no-show since we weren't able to complete it as scheduled. A no-show fee of ₱${booking.cancellation_fee_amount} was kept from your deposit. Contact us if you have questions.`
        : `Hi ${booking.customer_name}, we marked your booking for ${booking.event_date} as a no-show since we weren't able to complete it as scheduled. Contact us if you have questions.`,
    },
  };

  const msg = messages[newStatus];
  if (!msg) return; // no notification defined for this status (e.g. 'inquiry', 'pending_review')

  if (booking.customer_email) {
    await notifySafely(() => sendEmail(booking.customer_email, msg.subject, msg.body), `email:${newStatus}`);
  }
  if (booking.customer_phone) {
    await notifySafely(() => sendSms(booking.customer_phone, msg.body), `sms:${newStatus}`);
  }
}

/**
 * Call this wherever payment_status flips to 'paid' (e.g. after admin
 * confirms proof_of_payment_url, or a payment webhook fires).
 */
async function notifyPaymentReceived(bookingId, amountReceived) {
  const booking = await getBookingWithCustomer(bookingId);
  if (!booking) return;

  const body = `Hi ${booking.customer_name}, we've received your payment of ₱${amountReceived} for booking #${booking.id}. Thank you!`;

  if (booking.customer_email) {
    await notifySafely(() => sendEmail(booking.customer_email, `Payment Received — Ref #${booking.id}`, body), 'email:payment');
  }
  if (booking.customer_phone) {
    await notifySafely(() => sendSms(booking.customer_phone, body), 'sms:payment');
  }
}

/**
 * Call this when a damage_reports.charge_amount gets set (i.e. an
 * assessment was just completed) — lets the customer know before it
 * surfaces as a surprise on their next invoice.
 */
async function notifyDamageCharge(bookingId, description, chargeAmount) {
  const booking = await getBookingWithCustomer(bookingId);
  if (!booking) return;

  const body = `Hi ${booking.customer_name}, a damage charge of ₱${chargeAmount} was assessed on booking #${booking.id} (${description}). Contact us if you have questions.`;

  if (booking.customer_email) {
    await notifySafely(() => sendEmail(booking.customer_email, `Damage Charge Notice — Ref #${booking.id}`, body), 'email:damage');
  }
  if (booking.customer_phone) {
    await notifySafely(() => sendSms(booking.customer_phone, body), 'sms:damage');
  }
}

/**
 * Call this when id_returned flips to TRUE — lets the customer know their
 * collateral ID is confirmed returned (useful paper trail for disputes).
 */
async function notifyIdReturned(bookingId) {
  const booking = await getBookingWithCustomer(bookingId);
  if (!booking) return;

  const body = `Hi ${booking.customer_name}, confirming your ${booking.id_held || 'ID'} has been returned for booking #${booking.id}.`;

  if (booking.customer_phone) {
    await notifySafely(() => sendSms(booking.customer_phone, body), 'sms:id_returned');
  }
}

/**
 * Call this from services/review-nudges.js, one day after a booking
 * completes, if the customer hasn't left a review yet. Separate from the
 * "thanks for renting" message already sent at completion time (see
 * `completed` above) — that one goes out the moment the job wraps, before
 * the customer has had a chance to actually use/return everything; this
 * is the deliberate day-later follow-up that's more likely to land while
 * the event is still fresh in their mind.
 */
async function notifyReviewRequest(bookingId) {
  const booking = await getBookingWithCustomer(bookingId);
  if (!booking) return;

  const body = `Hi ${booking.customer_name}, we hope your event went great! If you have a minute, we'd really appreciate a review of your rental — just log in to your account and leave a rating for booking #${booking.id}.`;

  if (booking.customer_email) {
    await notifySafely(() => sendEmail(booking.customer_email, `How did we do? — Ref #${booking.id}`, body), 'email:review_request');
  }
  if (booking.customer_phone) {
    await notifySafely(() => sendSms(booking.customer_phone, body), 'sms:review_request');
  }
}

module.exports = {
  notifyBookingStatusChange,
  notifyPaymentReceived,
  notifyDamageCharge,
  notifyIdReturned,
  notifyReviewRequest,
};