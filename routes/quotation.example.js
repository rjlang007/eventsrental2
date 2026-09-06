// Example routes for the quotation engine. Merge into your real routes
// (likely alongside bookings.js) — kept standalone here so nothing of
// yours gets overwritten.

const express = require('express');
const router = express.Router();
const { requireAuth, requireRole } = require('../middleware/auth');
const { calculateQuotation } = require('../services/quotation');
const { renderReceiptHtml } = require('../services/receipt');

// POST /quotation/preview
// Public — no auth required. Powers the live "running total" on the
// customer's booking form as they pick items/quantities/dates.
// Body: { items: [{item_type_id, quantity, days_rented}], addons: [...],
//         fulfillment_method, delivery_zone_id, delivery_km, voucher_code, customer_id }
router.post('/quotation/preview', async (req, res) => {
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
// gets attached to a booking as its official quotation (e.g. saved as a
// PDF, emailed, or shown as the receipt once payment is confirmed).
// Same body shape as /preview, plus optional booking_id to link it.
router.post('/quotation/official', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  try {
    const breakdown = await calculateQuotation(req.body);
    // Optional: persist this breakdown against the booking for a permanent
    // record, e.g.:
    //   await pool.query(
    //     'UPDATE bookings SET subtotal=$1, delivery_fee=$2, deposit_paid=$3 WHERE id=$4',
    //     [breakdown.item_subtotal + breakdown.addon_subtotal, breakdown.delivery?.fee || 0,
    //      breakdown.deposit_required, req.body.booking_id]
    //   );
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
// Returns a printable HTML receipt (customer or admin can print-to-PDF).
// Body: same as /preview, plus { bookingRef, customerName, eventDate }
router.post('/quotation/receipt-html', async (req, res) => {
  const { bookingRef, customerName, eventDate, ...quotationInput } = req.body;
  try {
    const breakdown = await calculateQuotation(quotationInput);
    const html = renderReceiptHtml(breakdown, { bookingRef, customerName, eventDate });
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