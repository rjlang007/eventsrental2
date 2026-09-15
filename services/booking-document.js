// Builds a quotation/receipt breakdown for an EXISTING booking from its
// stored booking_items/booking_addons rows (the rates actually charged at
// booking time — never recalculated against today's rates), and emails it
// to the customer as an HTML document. Used by both the manual "Send
// Quotation/Receipt" admin button and automatic sends on status change.

const pool = require('../db/pool');
const { renderReceiptHtml } = require('./receipt');
const { sendDocumentEmail } = require('./notify');

async function buildBookingBreakdown(bookingId) {
  const { rows: bookingRows } = await pool.query(
    `SELECT b.*, c.name AS customer_name, COALESCE(c.email, u.email) AS customer_email
     FROM bookings b JOIN customers c ON c.id = b.customer_id
     LEFT JOIN users u ON u.linked_customer_id = c.id AND u.deleted_at IS NULL
     WHERE b.id = $1`,
    [bookingId]
  );
  const booking = bookingRows[0];
  if (!booking) {
    const err = new Error(`Booking ${bookingId} not found`);
    err.code = 'BOOKING_NOT_FOUND';
    throw err;
  }

  const { rows: itemRows } = await pool.query(
    `SELECT bi.quantity, bi.rate_used, bi.days_rented, it.name
     FROM booking_items bi JOIN item_types it ON it.id = bi.item_type_id
     WHERE bi.booking_id = $1`,
    [bookingId]
  );
  const items = itemRows.map((r) => ({
    name: r.name,
    quantity: r.quantity,
    days_rented: r.days_rented,
    rate_used: Number(r.rate_used),
    line_total: round2(Number(r.rate_used) * r.quantity * r.days_rented),
  }));

  const { rows: addonRows } = await pool.query(
    `SELECT ba.quantity, ba.rate_used, a.name
     FROM booking_addons ba JOIN addons a ON a.id = ba.addon_id
     WHERE ba.booking_id = $1`,
    [bookingId]
  );
  const addons = addonRows.map((r) => ({
    name: r.name,
    quantity: r.quantity,
    rate_used: Number(r.rate_used),
    line_total: round2(Number(r.rate_used) * r.quantity),
  }));

  const grandTotal = Number(booking.total_due) || 0;
  const depositRequired = Number(booking.deposit_paid) || 0;

  const breakdown = {
    items,
    addons,
    fulfillment_method: booking.fulfillment_method,
    delivery: booking.fulfillment_method === 'delivery'
      ? { zone_name: null, km: null, fee: Number(booking.delivery_fee) || 0 }
      : null,
    voucher: null,
    voucher_discount: 0,
    damage_deposit: Number(booking.damage_deposit) || 0,
    grand_total: grandTotal,
    deposit_required: depositRequired,
    balance_due: round2(grandTotal - depositRequired),
    generated_at: new Date().toISOString(),
  };

  return { booking, breakdown };
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Renders and emails the quotation (pre-payment estimate) or official
 * receipt (post-payment) for an existing booking to the customer on file.
 * Never throws on send failure — logs and returns a result object instead,
 * so a broken SMTP config can never break a booking action.
 *
 * @param {number} bookingId
 * @param {boolean} isReceipt  true = "Official Receipt", false = "Quotation"
 * @returns {Promise<object>} { sent, skipped?, error?, booking }
 */
async function sendBookingDocumentEmail(bookingId, isReceipt = false) {
  const { booking, breakdown } = await buildBookingBreakdown(bookingId);

  if (!booking.customer_email) {
    return { skipped: 'Customer has no email on file', booking };
  }

  const { rows: qrRows } = await pool.query(
    `SELECT provider, account_name, account_number, image_url FROM payment_qr_codes WHERE is_active = true ORDER BY display_order, id`
  );
  const { rows: settingsRows } = await pool.query(`SELECT payment_instructions FROM business_settings WHERE id = 1`);

  const html = renderReceiptHtml(breakdown, {
    bookingRef: String(booking.id),
    customerName: booking.customer_name,
    eventDate: booking.event_date,
    isReceipt,
    amountPaid: isReceipt ? Number(booking.deposit_paid) || 0 : null,
    paymentQrCodes: qrRows,
    paymentInstructions: settingsRows[0]?.payment_instructions || null,
  });

  const docLabel = isReceipt ? 'Official Receipt' : 'Quotation';
  const subject = `${docLabel} — Ref #${booking.id} — ${process.env.BUSINESS_NAME || 'Tables & Chairs Rental'}`;
  const plainTextFallback =
    `${docLabel} for booking #${booking.id}. Grand total: ${breakdown.grand_total}. ` +
    `Please view this email in an HTML-capable mail client for the full breakdown.`;

  const result = await sendDocumentEmail(booking.customer_email, subject, html, plainTextFallback);
  return { ...result, booking };
}

module.exports = { buildBookingBreakdown, sendBookingDocumentEmail };