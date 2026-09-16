// Example route showing how to wire the availability service into your
// existing Express app. Rename/merge this into your real routes/bookings.js
// - this file is intentionally standalone so it doesn't overwrite anything
// of yours.

const express = require('express');
const router = express.Router();
const { requireAuth, numericParamGuard } = require('../middleware/auth');
const { getRemainingQuantity, createBookingWithItems, getNextAvailableTime } = require('../services/availability');

router.param('itemTypeId', numericParamGuard('itemTypeId'));

// GET /availability/:itemTypeId?date=2026-09-05&days=2
// Lets the booking form show "3 left" before the customer submits.
router.get('/availability/:itemTypeId', async (req, res) => {
  const { date, days } = req.query;

  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'Query param "date" is required as YYYY-MM-DD' });
  }

  try {
    const remaining = await getRemainingQuantity(
      parseInt(req.params.itemTypeId, 10),
      date,
      days ? parseInt(days, 10) : 1
    );
    res.json({ item_type_id: parseInt(req.params.itemTypeId, 10), date, remaining });
  } catch (err) {
    console.error('Availability check failed:', err);
    res.status(500).json({ error: 'Failed to check availability' });
  }
});

// GET /availability/:itemTypeId/next?quantity=5&at=2026-09-01T15:30:00
// Customer-facing "when can I get this?" check. If not available right now,
// returns the soonest time enough stock frees up (end_time + cleaning/travel
// buffer from business_settings.turnaround_buffer_minutes), so the UI can
// show e.g. "5 chairs available from 4:00 PM today" instead of a flat no.
router.get('/availability/:itemTypeId/next', async (req, res) => {
  const { quantity, at } = req.query;
  const itemTypeId = parseInt(req.params.itemTypeId, 10);
  const requestedQuantity = parseInt(quantity, 10) || 1;
  const requestedAt = at ? new Date(at) : new Date();

  if (isNaN(requestedAt.getTime())) {
    return res.status(400).json({ error: 'Query param "at" must be a valid date/time' });
  }

  try {
    const result = await getNextAvailableTime(itemTypeId, requestedQuantity, requestedAt);

    if (result.availableAt === null) {
      return res.json({
        item_type_id: itemTypeId,
        requested_quantity: requestedQuantity,
        message: `Only ${result.totalUsable} units of this item exist - this quantity is never available at once.`,
        available_now: false,
        available_at: null,
        total_usable: result.totalUsable,
      });
    }

    const message = result.availableNow
      ? `${requestedQuantity} available now.`
      : `Fully booked until ${result.availableAt.toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' })} - allowing time for pickup and cleaning.`;

    res.json({
      item_type_id: itemTypeId,
      requested_quantity: requestedQuantity,
      message,
      available_now: result.availableNow,
      available_at: result.availableAt,
      total_usable: result.totalUsable,
    });
  } catch (err) {
    console.error('Next-availability check failed:', err);
    res.status(500).json({ error: 'Failed to check next availability' });
  }
});

// POST /bookings
// Body: { customer_id, event_date, start_time, end_time, delivery_address,
//         fulfillment_method, subtotal, items: [{ item_type_id, batch_id, quantity, rate_used, days_rented }] }
router.post('/bookings', requireAuth, async (req, res) => {
  const { items, ...bookingData } = req.body;

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required' });
  }

  try {
    const bookingId = await createBookingWithItems(bookingData, items);
    res.status(201).json({ booking_id: bookingId });
  } catch (err) {
    if (err.code === 'AVAILABILITY_CONFLICT') {
      return res.status(409).json({ error: err.message, details: err.details });
    }
    console.error('Booking creation failed:', err);
    res.status(500).json({ error: 'Failed to create booking' });
  }
});

module.exports = router;