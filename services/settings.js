const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { geocodeAddress, haversineDistanceKm } = require('../utils/geocode');

router.param('id', numericParamGuard('Id'));

// ---------- Delivery Zones (Algorithm 5B fee calculator inputs) ----------

router.get('/delivery-zones', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM delivery_zones ORDER BY max_km ASC NULLS LAST');
  res.json(rows);
});

router.post('/delivery-zones', requireAuth, requireRole('admin'), async (req, res) => {
  const { zone_name, base_fee, per_km_rate, max_km } = req.body;
  if (!zone_name) return res.status(400).json({ error: 'zone_name is required' });
  const { rows } = await pool.query(
    `INSERT INTO delivery_zones (zone_name, base_fee, per_km_rate, max_km) VALUES ($1,$2,$3,$4) RETURNING *`,
    [zone_name, base_fee || 0, per_km_rate || 0, max_km || null]
  );
  res.status(201).json(rows[0]);
});

router.patch('/delivery-zones/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { zone_name, base_fee, per_km_rate, max_km } = req.body;
  const { rows } = await pool.query(
    `UPDATE delivery_zones SET zone_name = COALESCE($1,zone_name), base_fee = COALESCE($2,base_fee),
       per_km_rate = COALESCE($3,per_km_rate), max_km = COALESCE($4,max_km) WHERE id = $5 RETURNING *`,
    [zone_name, base_fee, per_km_rate, max_km, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Zone not found' });
  res.json(rows[0]);
});

// GET /settings/delivery-fee?distance_km=8 - Algorithm 5B: base_fee + (distance_km * per_km_rate)
router.get('/delivery-fee', async (req, res) => {
  const distanceKm = Number(req.query.distance_km);
  if (isNaN(distanceKm)) return res.status(400).json({ error: 'distance_km is required' });

  const { rows } = await pool.query(
    `SELECT * FROM delivery_zones WHERE max_km IS NULL OR max_km >= $1 ORDER BY max_km ASC NULLS LAST LIMIT 1`,
    [distanceKm]
  );
  const zone = rows[0];
  if (!zone) return res.status(404).json({ error: 'No delivery zone covers that distance' });

  const fee = Number(zone.base_fee) + distanceKm * Number(zone.per_km_rate);
  res.json({ zone: zone.zone_name, distance_km: distanceKm, delivery_fee: Math.round(fee) });
});

// GET /settings/delivery-quote?address=... - Section 4's "delivery zone/fee
// calculator based on mapped address." Geocodes the address, computes
// straight-line distance from your business origin (BUSINESS_LAT/LNG in
// .env), then reuses the same zone/fee logic as /settings/delivery-fee.
// Straight-line distance is an approximation of actual driving distance -
// fine for zone-tier pricing, not for anything requiring turn-by-turn routing.
router.get('/delivery-quote', async (req, res) => {
  const { address } = req.query;
  if (!address) return res.status(400).json({ error: 'address is required' });

  const originLat = Number(process.env.BUSINESS_LAT);
  const originLng = Number(process.env.BUSINESS_LNG);
  if (isNaN(originLat) || isNaN(originLng)) {
    return res.status(500).json({ error: 'BUSINESS_LAT/BUSINESS_LNG are not configured in .env - set your shop/warehouse coordinates first.' });
  }

  try {
    const geocoded = await geocodeAddress(address);
    if (!geocoded) {
      return res.status(404).json({ error: 'Could not find that address. Try a more specific address (barangay + city).' });
    }

    const distanceKm = haversineDistanceKm(originLat, originLng, geocoded.latitude, geocoded.longitude);

    const { rows } = await pool.query(
      `SELECT * FROM delivery_zones WHERE max_km IS NULL OR max_km >= $1 ORDER BY max_km ASC NULLS LAST LIMIT 1`,
      [distanceKm]
    );
    const zone = rows[0];
    if (!zone) {
      return res.status(404).json({ error: 'That address is outside all configured delivery zones.', distance_km: Math.round(distanceKm * 10) / 10 });
    }

    const fee = Number(zone.base_fee) + distanceKm * Number(zone.per_km_rate);

    res.json({
      matched_address: geocoded.display_name,
      latitude: geocoded.latitude,
      longitude: geocoded.longitude,
      distance_km: Math.round(distanceKm * 10) / 10,
      zone: zone.zone_name,
      delivery_fee: Math.round(fee),
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not geocode that address right now - try again shortly.' });
  }
});

// ---------- Add-ons ----------

router.get('/addons', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM addons ORDER BY id');
  res.json(rows);
});

router.post('/addons', requireAuth, requireRole('admin', 'owner'), async (req, res) => {
  const { name, rate, owner_id } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const effectiveOwnerId = req.user.role === 'owner' ? req.user.linked_owner_id : owner_id;
  const { rows } = await pool.query(
    `INSERT INTO addons (name, rate, owner_id) VALUES ($1,$2,$3) RETURNING *`,
    [name, rate || 0, effectiveOwnerId || null]
  );
  res.status(201).json(rows[0]);
});

// ---------- Expenses (Section 4, internal bookkeeping) ----------

router.get('/expenses', requireAuth, requireRole('admin'), async (req, res) => {
  const { category, related_booking_id } = req.query;
  const conditions = [];
  const params = [];
  if (category) { params.push(category); conditions.push(`category = $${params.length}`); }
  if (related_booking_id) { params.push(related_booking_id); conditions.push(`related_booking_id = $${params.length}`); }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const { rows } = await pool.query(`SELECT * FROM expenses ${where} ORDER BY expense_date DESC`, params);
  res.json(rows);
});

router.post('/expenses', requireAuth, requireRole('admin'), async (req, res) => {
  const { category, description, amount, related_booking_id, owner_id, expense_date } = req.body;
  if (!category || amount == null) return res.status(400).json({ error: 'category and amount are required' });
  const { rows } = await pool.query(
    `INSERT INTO expenses (category, description, amount, related_booking_id, owner_id, expense_date)
     VALUES ($1,$2,$3,$4,$5,COALESCE($6, CURRENT_DATE)) RETURNING *`,
    [category, description || null, amount, related_booking_id || null, owner_id || null, expense_date || null]
  );
  res.status(201).json(rows[0]);
});

// ---------- Business Settings (Section 8 T&Cs numbers) ----------

router.get('/business', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM business_settings WHERE id = 1');
  res.json(rows[0]);
});

router.patch('/business', requireAuth, requireRole('admin'), async (req, res) => {
  const {
    deposit_percent, damage_deposit_amount, rental_window_hours, late_fee_per_hour,
    cleaning_fee_per_item, full_refund_days_before, partial_refund_days_before, partial_refund_percent,
    service_fee_percent,
  } = req.body;

  // service_fee_percent (Wife/Mother's cut credited to Randall) is validated
  // to a sane 0-100 range here rather than left to the DB, since a bad value
  // here would silently distort every future booking's earnings split.
  if (service_fee_percent != null && (isNaN(service_fee_percent) || service_fee_percent < 0 || service_fee_percent > 100)) {
    return res.status(400).json({ error: 'service_fee_percent must be a number between 0 and 100' });
  }

  const { rows } = await pool.query(
    `UPDATE business_settings SET
       deposit_percent = COALESCE($1, deposit_percent),
       damage_deposit_amount = COALESCE($2, damage_deposit_amount),
       rental_window_hours = COALESCE($3, rental_window_hours),
       late_fee_per_hour = COALESCE($4, late_fee_per_hour),
       cleaning_fee_per_item = COALESCE($5, cleaning_fee_per_item),
       full_refund_days_before = COALESCE($6, full_refund_days_before),
       partial_refund_days_before = COALESCE($7, partial_refund_days_before),
       partial_refund_percent = COALESCE($8, partial_refund_percent),
       service_fee_percent = COALESCE($9, service_fee_percent),
       updated_at = now()
     WHERE id = 1 RETURNING *`,
    [deposit_percent, damage_deposit_amount, rental_window_hours, late_fee_per_hour,
     cleaning_fee_per_item, full_refund_days_before, partial_refund_days_before, partial_refund_percent,
     service_fee_percent]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_business_settings', 'business_settings', 1, $2)`,
    [req.user.sub, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
});

// GET /settings/terms - renders the live Section 8 T&Cs text from current
// business_settings + item_types, for display before a booking is submitted.
// The exact string returned here is what routes/bookings.js snapshots onto
// the booking when the customer accepts it.
router.get('/terms', async (req, res) => {
  const { rows: settingsRows } = await pool.query('SELECT * FROM business_settings WHERE id = 1');
  const s = settingsRows[0];

  const { rows: itemRows } = await pool.query(
    `SELECT name, base_rental_rate FROM item_types WHERE name IN ('6ft Table', '4ft Table')`
  );
  const tableRates = itemRows
    .map((r) => `₱${r.base_rental_rate} for ${r.name.toLowerCase()}`)
    .join(', ');

  const text = `TERMS & CONDITIONS

1. Reservation & Payment
- A booking is only confirmed once approved by the admin, even if payment has been submitted.
- A deposit of ${s.deposit_percent}% is required to be considered for a reservation; the balance is due on/before the event date.
- A refundable damage deposit of ₱${s.damage_deposit_amount} per set is required, returned within 3-5 business days after inspection, minus any applicable deductions.

2. Rental Period
- Standard rental covers a ${s.rental_window_hours}-hour window from the agreed time.
- Late return beyond the agreed time incurs an additional charge of ₱${s.late_fee_per_hour} per hour, or a full additional day's rate if returned the following day.

2.5 ID Collateral
- Renter agrees to present one valid government-issued ID at the time of delivery/pickup, which will be held physically as collateral for the duration of the rental.
- The ID will be returned once the rented items are returned and inspected in acceptable condition.
- No photo or copy of the ID is taken, stored, or uploaded - it is held physically only and returned in person.

3. Care & Handling
- Renter agrees not to write, tape, staple, nail, or drill on any rented item.
- Items must not be dragged on rough or wet ground, or placed near open flame/heat sources.
- Renter is responsible for items from the time of delivery/pickup until return.

4. Damage & Loss
- Minor wear (light scuffs) incurs no charge.
- Repairable damage is charged at cost of repair, deducted from the damage deposit.
- Lost or irreparable items are charged at full replacement cost (${tableRates || 'current rate per item type'}), with the damage deposit applied first.
- Items returned dirty/stained incur a cleaning fee of ₱${s.cleaning_fee_per_item} per item.

5. Cancellation & Refunds
- Cancellations made ${s.full_refund_days_before}+ days before the event: full refund of deposit.
- Cancellations made within ${s.partial_refund_days_before}-${s.full_refund_days_before} days: ${s.partial_refund_percent}% refund of deposit.
- Cancellations made within 24 hours or no-shows: no refund.
- If the admin rejects a booking request, the deposit is refunded in full.

6. Right to Refuse Service
- The business reserves the right to decline or cancel any booking at its discretion, including but not limited to concerns about delivery location safety or prior transaction history.

By submitting a booking, the customer acknowledges and agrees to these terms.`;

  res.json({ text, rendered_at: new Date().toISOString() });
});

// ---------- Notifications ----------

router.get('/notifications', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
    [req.user.sub]
  );
  res.json(rows);
});

router.patch('/notifications/:id/read', requireAuth, async (req, res) => {
  const { rows } = await pool.query(
    `UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2 RETURNING *`,
    [req.params.id, req.user.sub]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Notification not found' });
  res.json(rows[0]);
});

module.exports = router;
