// Availability checking service.
// Wraps check_item_availability() (see db/migrations/001_check_item_availability.sql)
// and adds the transaction wrapper needed to close the race-condition window
// between "check" and "insert" when two customers book near-simultaneously.

const pool = require('../db/pool');

/**
 * Checks remaining stock for a single item_type over a date range.
 * Read-only — safe to call outside a transaction for pre-submit UI checks
 * (e.g. "3 left for this date" on the booking form).
 *
 * @param {number} itemTypeId
 * @param {string} startDate      'YYYY-MM-DD'
 * @param {number} days           days_rented for this line item (>= 1)
 * @param {number|null} excludeBookingId  pass the booking's own id when
 *        re-validating an existing booking on edit, so it doesn't collide
 *        with its own current reservation
 * @returns {Promise<number>} remaining quantity (can be negative if already oversold)
 */
async function getRemainingQuantity(itemTypeId, startDate, days, excludeBookingId = null) {
  const result = await pool.query(
    'SELECT check_item_availability($1, $2, $3, $4) AS remaining',
    [itemTypeId, startDate, days, excludeBookingId]
  );
  return result.rows[0].remaining;
}

/**
 * Validates a full cart of { item_type_id, quantity, days_rented } lines
 * against current availability. Returns a list of problems (empty = all OK).
 * Use this right before insert, inside the same transaction as the insert
 * (see createBookingWithItems below) to avoid a check-then-insert race.
 */
async function validateBookingItems(client, eventDate, items, excludeBookingId = null) {
  const problems = [];

  for (const item of items) {
    const days = item.days_rented || 1;
    const result = await client.query(
      'SELECT check_item_availability($1, $2, $3, $4) AS remaining',
      [item.item_type_id, eventDate, days, excludeBookingId]
    );
    const remaining = result.rows[0].remaining;

    if (remaining < item.quantity) {
      problems.push({
        item_type_id: item.item_type_id,
        requested: item.quantity,
        remaining: Math.max(remaining, 0),
      });
    }
  }

  return problems;
}

/**
 * Example transactional booking creation: validates availability and
 * inserts the booking + booking_items atomically. Adapt field names to
 * match your real bookings/booking_items insert logic if this differs
 * from your existing route.
 */
async function createBookingWithItems(bookingData, items) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const problems = await validateBookingItems(client, bookingData.event_date, items);
    if (problems.length > 0) {
      await client.query('ROLLBACK');
      const err = new Error('One or more items are unavailable for the selected date(s)');
      err.code = 'AVAILABILITY_CONFLICT';
      err.details = problems;
      throw err;
    }

    const bookingResult = await client.query(
      `INSERT INTO bookings (customer_id, event_date, start_time, end_time, delivery_address, fulfillment_method, subtotal)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        bookingData.customer_id,
        bookingData.event_date,
        bookingData.start_time,
        bookingData.end_time,
        bookingData.delivery_address,
        bookingData.fulfillment_method || 'pickup',
        bookingData.subtotal,
      ]
    );
    const bookingId = bookingResult.rows[0].id;

    for (const item of items) {
      await client.query(
        `INSERT INTO booking_items (booking_id, item_type_id, batch_id, quantity, rate_used, days_rented)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [bookingId, item.item_type_id, item.batch_id || null, item.quantity, item.rate_used, item.days_rented || 1]
      );
    }

    await client.query('COMMIT');
    return bookingId;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Finds the soonest time a given quantity of an item_type becomes available,
 * accounting for same-day turnover — e.g. "20 chairs rented until 3:00 PM,
 * customer wants 5 at 3:30 PM" should say "available from 4:00 PM" (adding
 * business_settings.turnaround_buffer_minutes for pickup travel + cleaning),
 * not just "unavailable today."
 *
 * This is intentionally separate from check_item_availability() (which stays
 * date-level, used at booking creation) because "next available" needs to
 * simulate stock freeing up over time, which is awkward to express as a
 * single SQL query — done here in JS instead.
 *
 * @param {number} itemTypeId
 * @param {number} requestedQuantity
 * @param {Date|string} requestedStart  when the customer wants the item from
 * @param {number|null} excludeBookingId
 * @returns {Promise<{
 *   availableNow: boolean,
 *   availableAt: Date|null,   // null only if total_usable < requestedQuantity (never enough stock)
 *   totalUsable: number
 * }>}
 */
async function getNextAvailableTime(itemTypeId, requestedQuantity, requestedStart, excludeBookingId = null) {
  const requestedAt = new Date(requestedStart);

  const [{ rows: usableRows }, { rows: bufferRows }] = await Promise.all([
    pool.query(
      `SELECT COUNT(*) AS total
       FROM inventory_units iu
       JOIN inventory_batches ib ON iu.batch_id = ib.id
       WHERE ib.item_type_id = $1
         AND iu.status NOT IN ('damaged', 'retired')`,
      [itemTypeId]
    ),
    pool.query('SELECT turnaround_buffer_minutes FROM business_settings WHERE id = 1'),
  ]);

  const totalUsable = parseInt(usableRows[0].total, 10);
  const bufferMinutes = bufferRows[0]?.turnaround_buffer_minutes ?? 60;

  if (totalUsable < requestedQuantity) {
    // Never enough physical stock for this quantity, regardless of timing.
    return { availableNow: false, availableAt: null, totalUsable };
  }

  // Pull every active commitment that hasn't fully freed up yet, with the
  // exact timestamp it frees (end_time + buffer, or end of last rented day
  // + buffer if no end_time was set on the booking).
  // 'ongoing' bookings are a special case: they're still physically out
  // and only free up when an admin marks them 'completed' (materials
  // recalled/collected — see PATCH /bookings/:id/status), which is a
  // manual event this function can't predict a timestamp for. Rather than
  // let the date-math below compute a free_at that may already be in the
  // past (falsely implying the stock is free right now when it may still
  // be sitting unreturned at a venue), treat an 'ongoing' commitment's
  // free_at as 'infinity' — it never "releases" in this simulation until
  // the admin actually completes it and check_item_availability picks
  // that up on the next call.
  const { rows: commitments } = await pool.query(
    `SELECT
       bi.quantity,
       CASE
         WHEN b.status = 'ongoing' THEN 'infinity'::timestamp
         ELSE (b.event_date
           + (COALESCE(bi.days_rented, 1) - 1) * INTERVAL '1 day'
           + COALESCE(b.end_time, TIME '23:59')
           + (bs.turnaround_buffer_minutes || ' minutes')::interval
         )
       END AS free_at
     FROM booking_items bi
     JOIN bookings b ON bi.booking_id = b.id
     CROSS JOIN business_settings bs
     WHERE bi.item_type_id = $1
       AND b.status NOT IN ('rejected', 'cancelled', 'completed')
       AND ($2::int IS NULL OR b.id != $2)
       AND (
         b.status = 'ongoing'
         OR (b.event_date
               + (COALESCE(bi.days_rented, 1) - 1) * INTERVAL '1 day'
               + COALESCE(b.end_time, TIME '23:59')
               + (bs.turnaround_buffer_minutes || ' minutes')::interval
             ) > $3
       )
     ORDER BY free_at ASC`,
    [itemTypeId, excludeBookingId, requestedAt]
  );

  // Greedy simulation: start assuming every one of those commitments is
  // still holding its units at requestedAt (conservative — safe against
  // overselling), then release them one at a time in order of free_at,
  // checking after each release whether enough is now free.
  let committed = commitments.reduce((sum, c) => sum + c.quantity, 0);

  if (totalUsable - committed >= requestedQuantity) {
    return { availableNow: true, availableAt: requestedAt, totalUsable };
  }

  for (const c of commitments) {
    committed -= c.quantity;
    if (totalUsable - committed >= requestedQuantity) {
      // pg represents 'infinity'::timestamp as the JS primitive Infinity,
      // not a Date — that's an 'ongoing', not-yet-recalled commitment (see
      // query above), so there's no knowable free_at yet. Report null
      // rather than an Invalid Date from `new Date(Infinity)`.
      const availableAt = c.free_at === Infinity ? null : new Date(c.free_at);
      return { availableNow: false, availableAt, totalUsable };
    }
  }

  // Shouldn't normally hit this (totalUsable >= requestedQuantity was already
  // confirmed above), but guards against a logic edge case rather than
  // returning a misleading result.
  return { availableNow: false, availableAt: null, totalUsable };
}

module.exports = {
  getRemainingQuantity,
  validateBookingItems,
  createBookingWithItems,
  getNextAvailableTime,
};