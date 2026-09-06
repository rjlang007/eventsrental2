// Directory: routes/quotation.js
//
// Mounted flat at app.use('/', quotationRoutes) in server.js (paths below
// already include the /quotation prefix). Was previously shipped as
// routes/quotation.example.js and never actually wired into server.js —
// meaning /quotation/preview, /quotation/official, and
// /quotation/receipt-html did not exist despite the README describing
// them. Fixed here and paired with the services/receipt.js fix so
// renderReceiptHtml actually exists.

const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { calculateQuotation } = require('../services/quotation');
const { renderReceiptHtml } = require('../services/receipt');
const pool = require('../db/pool');
// Same gap as routes/bookings.js: built in middleware/rateLimit.js but
// never wired in. These two endpoints below are intentionally public/
// unauthenticated, which is exactly the kind of route this limiter exists
// to protect — without it, either could be hit unlimited times (up to the
// generous global 300/15min cap) to hammer the DB or scrape pricing rules.
const { publicApiLimiter } = require('../middleware/rateLimit');

// Shared by /quotation/receipt-html — pulls the active static payment QR
// codes + admin instructions (Phase 2, item #7) so renderReceiptHtml (a
// pure function, no DB access) can show customers where to pay. Never
// throws: a payment-QR lookup failure shouldn't block a quotation/receipt
// from rendering.
async function getPaymentQrContext() {
  try {
    const [{ rows: qrRows }, { rows: settingsRows }] = await Promise.all([
      pool.query(`SELECT provider, account_name, account_number, image_url FROM payment_qr_codes WHERE is_active = true ORDER BY display_order, id`),
      pool.query(`SELECT payment_instructions, tin, receipt_authority_number, receipts_are_bir_registered FROM business_settings WHERE id = 1`),
    ]);
    const s = settingsRows[0] || {};
    return {
      paymentQrCodes: qrRows,
      paymentInstructions: s.payment_instructions || null,
      tin: s.tin || null,
      receiptAuthorityNumber: s.receipt_authority_number || null,
      receiptsAreBirRegistered: !!s.receipts_are_bir_registered,
    };
  } catch (err) {
    console.error('Could not load payment QR context:', err);
    return { paymentQrCodes: [], paymentInstructions: null, tin: null, receiptAuthorityNumber: null, receiptsAreBirRegistered: false };
  }
}

// Atomically claims the next sequential receipt number (BIR requires
// gap-free numbering once receipts are officially registered). Only
// called when actually printing a receipt (isReceipt === true), never for
// quotations/previews, so the counter isn't burned on estimates.
async function claimNextReceiptNumber() {
  const { rows } = await pool.query(
    `UPDATE business_settings SET next_receipt_number = next_receipt_number + 1
     WHERE id = 1 RETURNING next_receipt_number - 1 AS claimed`
  );
  return rows[0]?.claimed ?? null;
}

// POST /quotation/preview
// Public — no auth required. Powers the live "running total" on the
// customer's booking form as they pick items/quantities/dates, and
// answers the "how much would this cost / what's the breakdown" question
// before they commit to anything.
// Body: { items: [{item_type_id, quantity, days_rented}], addons: [...],
//         fulfillment_method, delivery_zone_id, delivery_km, voucher_code, customer_id }
router.post('/quotation/preview', publicApiLimiter, async (req, res) => {
  try {
    const breakdown = await calculateQuotation(req.body);
    res.json(breakdown);
  } catch (err) {
    if (err.code) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('Quotation preview failed:', err);
    res.status(500).json({ error: 'Failed to calculate quotation' });
  }
});

// POST /quotation/official
// Admin/owner only — generates the same breakdown but is the version that
// gets attached to a booking as its official quotation.
// Same body shape as /preview, plus optional booking_id to link it.
router.post('/quotation/official', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  try {
    const breakdown = await calculateQuotation(req.body);
    res.json({ ...breakdown, generated_by: req.user.id, official: true });
  } catch (err) {
    if (err.code) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('Official quotation failed:', err);
    res.status(500).json({ error: 'Failed to generate quotation' });
  }
});

// POST /quotation/receipt-html
// Returns a printable HTML quotation/receipt (customer or admin opens it
// and uses the browser's Print -> Save as PDF for a PDF copy — no extra
// PDF dependency needed).
//
// Body is either:
//   (a) a live quote: { items, addons, fulfillment_method, delivery_zone_id,
//       delivery_km, voucher_code, customer_id, ...meta } — recalculated
//       against CURRENT rates via calculateQuotation(). Use this for a
//       pre-booking "what would this cost" preview.
//   (b) a pre-computed breakdown for an EXISTING booking:
//       { breakdown: {...}, ...meta } — rendered as-is, no recalculation.
//       Use this for an already-placed booking's receipt/quotation, so the
//       document reflects what was actually charged at booking time, not
//       today's (possibly since-changed) rates. Also avoids requiring
//       delivery_zone_id/delivery_km, which existing bookings don't store.
// meta = { bookingRef, customerName, eventDate, isReceipt, amountPaid }
router.post('/quotation/receipt-html', publicApiLimiter, async (req, res) => {
  const { bookingRef, customerName, eventDate, isReceipt, amountPaid, breakdown: providedBreakdown, ...quotationInput } = req.body;
  try {
    // eventDate (camelCase, meta-only above) also needs to reach
    // calculateQuotation as event_date so seasonal pricing rules can be
    // checked against it — without this, a live "what would this cost"
    // preview would always show 0% seasonal surcharge even during a
    // peak-pricing window.
    const breakdown = providedBreakdown || (await calculateQuotation({ ...quotationInput, event_date: eventDate }));
    const { paymentQrCodes, paymentInstructions, tin, receiptAuthorityNumber, receiptsAreBirRegistered } = await getPaymentQrContext();
    // Only burn a sequential receipt number for an actual receipt, and
    // only once BIR registration is switched on — otherwise there's
    // nothing to number yet (see claimNextReceiptNumber above).
    const receiptNumber = (isReceipt && receiptsAreBirRegistered) ? await claimNextReceiptNumber() : null;
    const html = renderReceiptHtml(breakdown, {
      bookingRef,
      customerName,
      eventDate,
      isReceipt: !!isReceipt,
      amountPaid: amountPaid ?? null,
      paymentQrCodes,
      paymentInstructions,
      tin,
      receiptAuthorityNumber,
      receiptsAreBirRegistered,
      receiptNumber,
    });
    res.set('Content-Type', 'text/html');
    res.send(html);
  } catch (err) {
    if (err.code) {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    console.error('Receipt generation failed:', err);
    res.status(500).json({ error: 'Failed to generate receipt' });
  }
});

module.exports = router;