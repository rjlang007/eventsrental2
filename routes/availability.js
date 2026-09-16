// Directory: routes/availability.js
//
// Mounted flat at app.use('/', availabilityRoutes) in server.js (paths
// below already include the /availability prefix). Was previously shipped
// as routes/availability.example.js and never wired into server.js, so
// "3 left" / "available from 4:00 PM" live-stock checks on the booking
// form had no endpoint to call.
//
// NOTE: the original example file also included a duplicate POST /bookings
// handler. routes/bookings.js already has its own POST / (mounted at
// /bookings), so that duplicate was intentionally NOT carried over here -
// keeping it would have created two competing booking-creation code paths.

const express = require('express');
const router = express.Router();
const { numericParamGuard } = require('../middleware/auth');
const { getRemainingQuantity, getNextAvailableTime } = require('../services/availability');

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
// Customer-facing "when can I get this?" check. If not available right
// now, returns the soonest time enough stock frees up (end_time +
// cleaning/travel buffer from business_settings.turnaround_buffer_minutes).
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
      // Two different reasons land here - tell them apart so the message
      // isn't misleading:
      //   - totalUsable < requestedQuantity: there's simply never enough
      //     physical stock for this quantity, no matter the timing.
      //   - otherwise: the shortfall is being held by an 'ongoing' booking
      //     that hasn't been marked 'completed' (recalled/collected) yet,
      //     so there's no knowable timestamp to predict - it depends on
      //     an admin action, not the clock.
      const message = result.totalUsable < requestedQuantity
        ? `Only ${result.totalUsable} units of this item exist - this quantity is never available at once.`
        : `Currently unavailable - some units are still out on an ongoing rental and haven't been marked returned yet. Check back once that booking is completed.`;
      return res.json({
        item_type_id: itemTypeId,
        requested_quantity: requestedQuantity,
        message,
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

module.exports = router;
