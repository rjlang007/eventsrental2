const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const pool = require('../db/pool');
const { requireAuth, requireRole, numericParamGuard } = require('../middleware/auth');
const { geocodeAddress, haversineDistanceKm } = require('../utils/geocode');
const { getSeasonalSurcharge } = require('../services/pricing');
const { suggestedQuantityFor, estimateSpaceSqm, maxGuestsBySpace, maxGuestsByStock, getTotalUsableStockByItemType } = require('../services/capacity');
const { getRemainingQuantity } = require('../services/availability');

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

// GET /settings/delivery-quote?lat=..&lng=..  - OR  ?address=...
//
// Section 4's "delivery zone/fee calculator based on mapped address," plus
// the map-pin flow: if the customer dropped a pin (Shopee/Google-Maps style)
// on the booking form, the browser already has an exact lat/lng - send that
// directly and skip geocoding entirely (faster, no dependency on Nominatim,
// and more accurate than a geocoded address string). `address` is still
// accepted and geocoded server-side as a fallback for anyone who types an
// address instead of using the map.
//
// This is a QUOTATION only - a same-shape estimate the customer sees before
// booking, using the same zone/fee math staff use later. It is never treated
// as a live/guaranteed price; the booking is still reviewed by hand.
//
// Straight-line distance is an approximation of actual driving distance -
// fine for zone-tier pricing, not for anything requiring turn-by-turn routing.
router.get('/delivery-quote', async (req, res) => {
  const { address } = req.query;
  const queryLat = req.query.lat != null ? Number(req.query.lat) : null;
  const queryLng = req.query.lng != null ? Number(req.query.lng) : null;
  const hasPin = queryLat != null && queryLng != null && !isNaN(queryLat) && !isNaN(queryLng);

  if (!hasPin && !address) {
    return res.status(400).json({ error: 'Provide either lat & lng (a map pin) or an address.' });
  }
  if (hasPin && (queryLat < -90 || queryLat > 90 || queryLng < -180 || queryLng > 180)) {
    return res.status(400).json({ error: 'lat/lng are outside valid coordinate ranges.' });
  }

  const { lat: originLat, lng: originLng, radiusKm } = await resolveBusinessOrigin();
  if (isNaN(originLat) || isNaN(originLng)) {
    return res.status(500).json({ error: 'The shop/warehouse location has not been set yet - an admin needs to pin it under Settings > Shop Location.' });
  }

  try {
    let pointLat, pointLng, matchedAddress = null;

    if (hasPin) {
      pointLat = queryLat;
      pointLng = queryLng;
    } else {
      const geocoded = await geocodeAddress(address);
      if (!geocoded) {
        return res.status(404).json({ error: 'Could not find that address. Try a more specific address (barangay + city), or drop a pin on the map instead.' });
      }
      pointLat = geocoded.latitude;
      pointLng = geocoded.longitude;
      matchedAddress = geocoded.display_name;
    }

    const distanceKm = haversineDistanceKm(originLat, originLng, pointLat, pointLng);
    const roundedDistanceKm = Math.round(distanceKm * 10) / 10;

    // Perimeter check first: a pin/address beyond the configured delivery
    // radius still gets a heads-up rather than a bare 404, since a customer
    // just outside the line may still be worth a manual quote.
    const withinRadius = distanceKm <= radiusKm;

    const { rows } = await pool.query(
      `SELECT * FROM delivery_zones WHERE max_km IS NULL OR max_km >= $1 ORDER BY max_km ASC NULLS LAST LIMIT 1`,
      [distanceKm]
    );
    const zone = rows[0];

    if (!withinRadius || !zone) {
      return res.status(200).json({
        matched_address: matchedAddress,
        latitude: pointLat,
        longitude: pointLng,
        distance_km: roundedDistanceKm,
        within_radius: false,
        max_delivery_radius_km: radiusKm,
        delivery_fee: null,
        zone: null,
        note: `That location is about ${roundedDistanceKm}km away, outside our usual ${radiusKm}km delivery radius. We can still check availability - our team will confirm delivery in person.`,
      });
    }

    const fee = Number(zone.base_fee) + distanceKm * Number(zone.per_km_rate);

    res.json({
      matched_address: matchedAddress,
      latitude: pointLat,
      longitude: pointLng,
      distance_km: roundedDistanceKm,
      within_radius: true,
      max_delivery_radius_km: radiusKm,
      zone: zone.zone_name,
      delivery_fee: Math.round(fee),
    });
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not calculate a delivery quote right now - try again shortly.' });
  }
});

// ---------- Add-ons ----------

// Public/customer-facing - only add-ons the admin has enabled show up in
// the booking form's "Add-ons (optional)" picker.
router.get('/addons', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM addons WHERE is_active = true ORDER BY id');
  res.json(rows);
});

// GET /settings/addons/all - admin only. Includes disabled add-ons too, so
// they can be re-enabled later (mirrors GET /inventory/item-types/all).
router.get('/addons/all', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM addons ORDER BY id');
  res.json(rows);
});

// POST /settings/addons - admin only. Pricing (like item-type rates) is a
// Randall/admin-only decision; owners can still hold `owner_id` attribution
// on an addon for the earnings split, but can't set or change its rate.
router.post('/addons', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, rate, owner_id } = req.body;
  if (!name) return res.status(400).json({ error: 'name is required' });
  const { rows } = await pool.query(
    `INSERT INTO addons (name, rate, owner_id) VALUES ($1,$2,$3) RETURNING *`,
    [name, rate || 0, owner_id || null]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'created_addon', 'addons', $2, $3)`,
    [req.user.sub, rows[0].id, JSON.stringify(req.body)]
  );

  res.status(201).json(rows[0]);
});

// PATCH /settings/addons/:id - admin only (pricing changes). This was
// documented in the README's "Defaults applied" table but never actually
// implemented - addon rates (tablecloth/skirting/cover) had no edit route
// at all. Added here, mirroring the same admin-only + audit-log pattern
// already used for item-type rates and business_settings.
router.patch('/addons/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, rate, owner_id, is_active } = req.body;
  const { rows } = await pool.query(
    `UPDATE addons SET
       name = COALESCE($1, name),
       rate = COALESCE($2, rate),
       owner_id = COALESCE($3, owner_id),
       is_active = COALESCE($4, is_active)
     WHERE id = $5 RETURNING *`,
    [name, rate, owner_id, is_active, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Addon not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'changed_price', 'addons', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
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

// ---------- Guest-count suggestion rules ----------
// Powers the "how many tables/chairs do I need for 80 guests?" suggester
// on the customer booking form, AND the admin/owner capacity-planning
// tools below (space needed, and the real stock ceiling on how many
// guests can currently be served). ratio_per_guest is units needed per
// guest (e.g. 0.125 = 1 unit per 8 guests, 1.0 = 1 unit per guest).
// minimum_quantity is a floor (never suggest fewer than this even for a
// tiny guest count) and buffer_quantity is a flat number of extra units
// always added on top of the ratio math (e.g. spares for breakage), added
// AFTER rounding so it's a clean, predictable add-on. space_sqm_per_unit
// is optional - set it on the items that actually take up floor space
// (tables, tents, dance floors) to power the space-planning tools; leave
// it blank on items where footprint isn't the limiting factor.

router.get('/guest-count-rules', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.*, it.name AS item_type_name
     FROM guest_count_rules r
     JOIN item_types it ON it.id = r.item_type_id
     ORDER BY it.name`
  );
  res.json(rows);
});

function validateGuestCountRuleBody(body, { partial = false } = {}) {
  const { ratio_per_guest, minimum_quantity, buffer_quantity, space_sqm_per_unit } = body;
  if (!partial || ratio_per_guest !== undefined) {
    if (ratio_per_guest == null || isNaN(ratio_per_guest) || ratio_per_guest <= 0) {
      return 'ratio_per_guest is required and must be a positive number';
    }
  }
  if (minimum_quantity !== undefined && minimum_quantity !== null) {
    if (isNaN(minimum_quantity) || minimum_quantity < 0) return 'minimum_quantity must be zero or a positive number';
  }
  if (buffer_quantity !== undefined && buffer_quantity !== null) {
    if (isNaN(buffer_quantity) || buffer_quantity < 0) return 'buffer_quantity must be zero or a positive number';
  }
  if (space_sqm_per_unit !== undefined && space_sqm_per_unit !== null && space_sqm_per_unit !== '') {
    if (isNaN(space_sqm_per_unit) || space_sqm_per_unit <= 0) return 'space_sqm_per_unit must be a positive number, or left blank';
  }
  return null;
}

// POST /settings/guest-count-rules - admin only. One rule per item_type_id;
// re-posting the same item_type_id updates the existing rule instead of
// erroring, since "set the ratio for Chairs" is more natural than having
// to separately check whether a rule already exists first.
router.post('/guest-count-rules', requireAuth, requireRole('admin'), async (req, res) => {
  const { item_type_id, ratio_per_guest, minimum_quantity = 0, buffer_quantity = 0, notes = null, space_sqm_per_unit = null } = req.body;
  if (!item_type_id) return res.status(400).json({ error: 'item_type_id is required' });
  const validationError = validateGuestCountRuleBody(req.body);
  if (validationError) return res.status(400).json({ error: validationError });
  const { rows } = await pool.query(
    `INSERT INTO guest_count_rules (item_type_id, ratio_per_guest, minimum_quantity, buffer_quantity, notes, space_sqm_per_unit)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (item_type_id) DO UPDATE SET
       ratio_per_guest = EXCLUDED.ratio_per_guest,
       minimum_quantity = EXCLUDED.minimum_quantity,
       buffer_quantity = EXCLUDED.buffer_quantity,
       notes = EXCLUDED.notes,
       space_sqm_per_unit = EXCLUDED.space_sqm_per_unit
     RETURNING *`,
    [item_type_id, ratio_per_guest, minimum_quantity || 0, buffer_quantity || 0, notes, space_sqm_per_unit || null]
  );
  res.status(201).json(rows[0]);
});

// PATCH /settings/guest-count-rules/:id - admin only. Edits an existing
// rule in place by its own id (rather than re-upserting by item_type_id),
// so the admin UI can offer a proper "edit this rule" flow. Uses a
// sentinel (-1) rather than COALESCE for space_sqm_per_unit specifically,
// since COALESCE can never *clear* a value back to NULL once set - the
// admin needs to be able to remove a footprint estimate, not just change it.
router.patch('/guest-count-rules/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const validationError = validateGuestCountRuleBody(req.body, { partial: true });
  if (validationError) return res.status(400).json({ error: validationError });
  const { ratio_per_guest, minimum_quantity, buffer_quantity, notes } = req.body;
  const clearSpace = req.body.space_sqm_per_unit === null || req.body.space_sqm_per_unit === '';
  const space_sqm_per_unit = clearSpace ? null : (req.body.space_sqm_per_unit ?? undefined);
  const { rows } = await pool.query(
    `UPDATE guest_count_rules SET
       ratio_per_guest = COALESCE($1, ratio_per_guest),
       minimum_quantity = COALESCE($2, minimum_quantity),
       buffer_quantity = COALESCE($3, buffer_quantity),
       notes = COALESCE($4, notes),
       space_sqm_per_unit = CASE WHEN $6 THEN NULL ELSE COALESCE($5, space_sqm_per_unit) END
     WHERE id = $7 RETURNING *`,
    [ratio_per_guest, minimum_quantity, buffer_quantity, notes, space_sqm_per_unit, clearSpace, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Rule not found' });
  res.json(rows[0]);
});

router.delete('/guest-count-rules/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM guest_count_rules WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Rule not found' });
  res.status(204).end();
});

// GET /settings/guest-count-suggestion?guest_count=80&event_date=2026-12-05&venue_sqm=100
// Public, used live on the customer booking form as they type a guest
// count, AND by the admin "test a guest count" tool. Ratio math is
// rounded UP (Math.ceil) - under-suggesting seating is a worse failure
// mode than a slightly generous estimate - then buffer_quantity is added
// and the result is floored at minimum_quantity.
//
// Two OPTIONAL query params turn this from "here's the ratio math" into
// "here's the complete picture":
//   - event_date: each suggestion is checked against REAL remaining stock
//     for that date (via check_item_availability, the same function real
//     bookings use), so a suggestion that looks fine on paper but exceeds
//     what's actually free that day is flagged with enough_stock: false.
//   - venue_sqm: if provided, and at least one rule has space_sqm_per_unit
//     set, returns how many guests that venue size can actually fit -
//     separate from (and possibly lower than) the requested guest_count.
router.get('/guest-count-suggestion', async (req, res) => {
  const guestCount = Number(req.query.guest_count);
  if (!guestCount || isNaN(guestCount) || guestCount <= 0) {
    return res.status(400).json({ error: 'guest_count is required and must be a positive number' });
  }
  const eventDate = req.query.event_date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.event_date) ? req.query.event_date : null;
  const venueSqm = req.query.venue_sqm ? Number(req.query.venue_sqm) : null;

  const { rows } = await pool.query(
    `SELECT r.item_type_id, it.name AS item_type_name, r.ratio_per_guest, r.minimum_quantity, r.buffer_quantity, r.space_sqm_per_unit
     FROM guest_count_rules r
     JOIN item_types it ON it.id = r.item_type_id
     ORDER BY it.name`
  );

  const suggestions = [];
  for (const r of rows) {
    const suggestedQuantity = suggestedQuantityFor(r, guestCount);
    let stockInfo = {};
    if (eventDate) {
      const remaining = await getRemainingQuantity(r.item_type_id, eventDate, 1);
      stockInfo = { remaining_for_date: remaining, enough_stock: remaining >= suggestedQuantity };
    }
    suggestions.push({
      item_type_id: r.item_type_id,
      item_type_name: r.item_type_name,
      ratio_quantity: Math.ceil(guestCount * Number(r.ratio_per_guest)) + Number(r.buffer_quantity || 0),
      buffer_quantity: Number(r.buffer_quantity || 0),
      minimum_quantity: Number(r.minimum_quantity || 0),
      suggested_quantity: suggestedQuantity,
      space_sqm_per_unit: r.space_sqm_per_unit != null ? Number(r.space_sqm_per_unit) : null,
      ...stockInfo,
    });
  }

  const space = estimateSpaceSqm(rows, guestCount);
  const response = { guest_count: guestCount, suggestions, space_estimate: space };
  if (eventDate) response.event_date = eventDate;
  if (venueSqm) response.max_guests_by_venue_sqm = maxGuestsBySpace(rows, venueSqm);
  res.json(response);
});

// GET /settings/guest-count-capacity?event_date=2026-12-05 - admin only.
// The other half of "complete data": not "what do I suggest for N
// guests" but "what's the MOST guests we can say yes to, period." Without
// event_date, uses total owned-and-usable stock (the absolute fleet
// ceiling - useful for sales copy like "we can host up to X guests").
// With event_date, uses what's actually still free that day (accounting
// for existing bookings), which is the number that matters when a
// customer is asking about a specific date.
router.get('/guest-count-capacity', requireAuth, requireRole('admin'), async (req, res) => {
  const eventDate = req.query.event_date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.event_date) ? req.query.event_date : null;
  const { rows } = await pool.query(
    `SELECT r.item_type_id, it.name AS item_type_name, r.ratio_per_guest, r.minimum_quantity, r.buffer_quantity, r.space_sqm_per_unit
     FROM guest_count_rules r
     JOIN item_types it ON it.id = r.item_type_id
     ORDER BY it.name`
  );
  if (rows.length === 0) {
    return res.json({ max_guests: null, note: 'No guest-count rules configured yet - add at least one to compute a capacity ceiling.' });
  }

  let stockByItemTypeId;
  if (eventDate) {
    stockByItemTypeId = {};
    for (const r of rows) {
      stockByItemTypeId[r.item_type_id] = await getRemainingQuantity(r.item_type_id, eventDate, 1);
    }
  } else {
    stockByItemTypeId = await getTotalUsableStockByItemType(rows.map((r) => r.item_type_id));
  }

  const capacity = maxGuestsByStock(rows, stockByItemTypeId);
  const response = { ...capacity, basis: eventDate ? 'remaining_for_date' : 'total_owned_stock' };
  if (eventDate) response.event_date = eventDate;
  res.json(response);
});

// ---------- Package bundles ----------
// Named preset bundles (e.g. "Standard 50-pax Package") for the customer
// booking form's quick-select. IMPORTANT: package_price is a reference/
// marketing price only - applying a package auto-fills the itemized cart
// with its item types and quantities, and the booking's real subtotal
// still runs through the normal per-item rates in routes/bookings.js. This
// keeps the existing pricing/earnings-split logic completely untouched.

// Package cover photos - same public/uploads pattern as item-type photos
// and payment QR images: stored under public/uploads/ (served by
// express.static, no auth needed) since the booking form shows these to
// customers who may not be signed in yet.
const PACKAGE_PHOTO_DIR = path.join(__dirname, '..', 'public', 'uploads', 'package-photos');
if (!fs.existsSync(PACKAGE_PHOTO_DIR)) fs.mkdirSync(PACKAGE_PHOTO_DIR, { recursive: true });

const PACKAGE_PHOTO_ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const PACKAGE_PHOTO_MAX_SIZE = 5 * 1024 * 1024; // 5MB

const packagePhotoStorage = multer.diskStorage({
  destination: PACKAGE_PHOTO_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10);
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const packagePhotoUpload = multer({
  storage: packagePhotoStorage,
  limits: { fileSize: PACKAGE_PHOTO_MAX_SIZE },
  fileFilter: (req, file, cb) => {
    if (!PACKAGE_PHOTO_ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Photo must be JPEG, PNG, or WebP'));
    }
    cb(null, true);
  },
});

router.get('/packages', async (req, res) => {
  const { rows: packageRows } = await pool.query(
    `SELECT * FROM packages WHERE is_active = true ORDER BY id`
  );
  const { rows: itemRows } = await pool.query(
    `SELECT pi.package_id, pi.item_type_id, pi.quantity, it.name AS item_type_name
     FROM package_items pi
     JOIN item_types it ON it.id = pi.item_type_id`
  );
  const packages = packageRows.map((p) => ({
    ...p,
    items: itemRows.filter((i) => i.package_id === p.id),
  }));
  res.json(packages);
});

// GET /settings/packages/all - admin only, includes inactive packages
// (so a deactivated package can still be reactivated/edited, not just
// disappear from the admin's own view).
router.get('/packages/all', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows: packageRows } = await pool.query(`SELECT * FROM packages ORDER BY id`);
  const { rows: itemRows } = await pool.query(
    `SELECT pi.package_id, pi.item_type_id, pi.quantity, it.name AS item_type_name
     FROM package_items pi
     JOIN item_types it ON it.id = pi.item_type_id`
  );
  const packages = packageRows.map((p) => ({
    ...p,
    items: itemRows.filter((i) => i.package_id === p.id),
  }));
  res.json(packages);
});

// POST /settings/packages - admin only. body: { name, description, package_price, items: [{item_type_id, quantity}] }
router.post('/packages', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, description, package_price, items } = req.body;
  if (!name || !Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'name and a non-empty items array are required' });
  }
  for (const item of items) {
    if (!item.item_type_id || !item.quantity || item.quantity <= 0) {
      return res.status(400).json({ error: 'Every item needs a valid item_type_id and a positive quantity' });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO packages (name, description, package_price) VALUES ($1, $2, $3) RETURNING *`,
      [name, description || null, package_price || null]
    );
    const pkg = rows[0];
    for (const item of items) {
      await client.query(
        `INSERT INTO package_items (package_id, item_type_id, quantity) VALUES ($1, $2, $3)`,
        [pkg.id, item.item_type_id, item.quantity]
      );
    }
    await client.query('COMMIT');
    res.status(201).json(pkg);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not create package' });
  } finally {
    client.release();
  }
});

// PATCH /settings/packages/:id - admin only. Replaces name/description/price
// if provided, and REPLACES the full item list if `items` is provided (simpler
// and less error-prone than diffing individual item rows for a small preset list).
router.patch('/packages/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, description, package_price, items, is_active } = req.body;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `UPDATE packages SET
         name = COALESCE($1, name),
         description = COALESCE($2, description),
         package_price = COALESCE($3, package_price),
         is_active = COALESCE($4, is_active)
       WHERE id = $5 RETURNING *`,
      [name, description, package_price, is_active, req.params.id]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Package not found' });
    }

    if (Array.isArray(items)) {
      await client.query(`DELETE FROM package_items WHERE package_id = $1`, [req.params.id]);
      for (const item of items) {
        if (!item.item_type_id || !item.quantity || item.quantity <= 0) continue;
        await client.query(
          `INSERT INTO package_items (package_id, item_type_id, quantity) VALUES ($1, $2, $3)`,
          [req.params.id, item.item_type_id, item.quantity]
        );
      }
    }

    await client.query('COMMIT');
    res.json(rows[0]);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(err);
    res.status(500).json({ error: 'Could not update package' });
  } finally {
    client.release();
  }
});

// POST /settings/packages/:id/photo - admin only, multipart/form-data
// with a single file field "image". Sets/replaces the package's cover
// photo shown to customers on the booking form.
router.post('/packages/:id/photo', requireAuth, requireRole('admin'), packagePhotoUpload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'An image file is required' });

  const imageUrl = `/uploads/package-photos/${req.file.filename}`;
  const { rows } = await pool.query(
    `UPDATE packages SET image_url = $1 WHERE id = $2 RETURNING *`,
    [imageUrl, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Package not found' });

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_package_photo', 'packages', $2, $3)`,
    [req.user.sub, req.params.id, JSON.stringify({ image_url: imageUrl })]
  );

  res.json(rows[0]);
});

// ---------- Seasonal / peak pricing rules ----------
// Named date ranges (e.g. "Wedding Season", "Christmas Week") that add a
// surcharge on top of the item rental subtotal for bookings whose
// event_date falls inside the range - either a % of that subtotal
// (surcharge_type = 'percent') or a flat peso fee (surcharge_type =
// 'flat'). Actually applied in services/pricing.js -> services/quotation.js
// (preview) and routes/bookings.js (real booking creation) - this section
// is just CRUD for the rules themselves.

router.get('/seasonal-pricing-rules', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM seasonal_pricing_rules ORDER BY start_date`
  );
  res.json(rows);
});

function validateSeasonalRuleBody(body) {
  const { name, start_date, end_date, surcharge_type = 'percent', surcharge_percent, surcharge_amount } = body;
  if (!name || !start_date || !end_date) return 'name, start_date, and end_date are required';
  if (!['percent', 'flat'].includes(surcharge_type)) return "surcharge_type must be 'percent' or 'flat'";
  if (new Date(end_date) < new Date(start_date)) return 'end_date must be on or after start_date';
  if (surcharge_type === 'percent') {
    if (surcharge_percent == null || isNaN(surcharge_percent) || surcharge_percent <= 0) {
      return 'surcharge_percent must be a positive number when surcharge_type is "percent"';
    }
  } else {
    if (surcharge_amount == null || isNaN(surcharge_amount) || surcharge_amount <= 0) {
      return 'surcharge_amount must be a positive number when surcharge_type is "flat"';
    }
  }
  return null;
}

router.post('/seasonal-pricing-rules', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, start_date, end_date, surcharge_type = 'percent', surcharge_percent = 0, surcharge_amount = 0 } = req.body;
  const validationError = validateSeasonalRuleBody(req.body);
  if (validationError) return res.status(400).json({ error: validationError });
  try {
    const { rows } = await pool.query(
      `INSERT INTO seasonal_pricing_rules (name, start_date, end_date, surcharge_type, surcharge_percent, surcharge_amount)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [name, start_date, end_date, surcharge_type, surcharge_type === 'percent' ? surcharge_percent : 0,
       surcharge_type === 'flat' ? surcharge_amount : 0]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23514') return res.status(400).json({ error: 'end_date must be on or after start_date, and the surcharge value must be positive for the chosen type' });
    console.error(err);
    res.status(500).json({ error: 'Could not create seasonal pricing rule' });
  }
});

// PATCH /settings/seasonal-pricing-rules/:id - admin only. Also used to
// toggle is_active (deactivate a rule without losing its date range for
// next year, rather than deleting it outright).
router.patch('/seasonal-pricing-rules/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { name, start_date, end_date, surcharge_type, surcharge_percent, surcharge_amount, is_active } = req.body;
  if (surcharge_type !== undefined && !['percent', 'flat'].includes(surcharge_type)) {
    return res.status(400).json({ error: "surcharge_type must be 'percent' or 'flat'" });
  }
  try {
    const { rows } = await pool.query(
      `UPDATE seasonal_pricing_rules SET
         name = COALESCE($1, name),
         start_date = COALESCE($2, start_date),
         end_date = COALESCE($3, end_date),
         surcharge_type = COALESCE($4, surcharge_type),
         surcharge_percent = COALESCE($5, surcharge_percent),
         surcharge_amount = COALESCE($6, surcharge_amount),
         is_active = COALESCE($7, is_active)
       WHERE id = $8 RETURNING *`,
      [name, start_date, end_date, surcharge_type, surcharge_percent, surcharge_amount, is_active, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Rule not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23514') return res.status(400).json({ error: 'end_date must be on or after start_date, and the surcharge value must be positive for the chosen type' });
    console.error(err);
    res.status(500).json({ error: 'Could not update seasonal pricing rule' });
  }
});

router.delete('/seasonal-pricing-rules/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM seasonal_pricing_rules WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Rule not found' });
  res.status(204).end();
});

// GET /settings/seasonal-pricing-preview?event_date=YYYY-MM-DD&item_subtotal=1000
// Admin-only diagnostic used by the "test a date" tool on the Seasonal
// Pricing page - shows exactly which rule (if any) would apply to a given
// event date and subtotal, without having to create a real booking to find
// out. Uses the exact same resolution logic as real bookings.
router.get('/seasonal-pricing-preview', requireAuth, requireRole('admin'), async (req, res) => {
  const { event_date, item_subtotal } = req.query;
  if (!event_date) return res.status(400).json({ error: 'event_date is required' });
  const subtotal = Number(item_subtotal) || 0;
  const surcharge = await getSeasonalSurcharge(pool, event_date, subtotal);
  res.json({ event_date, item_subtotal: subtotal, ...surcharge });
});

// ---------- Blackout dates (Quick win #2 - business-wide closures) ----------
// Named date ranges during which NO new booking may be placed at all -
// distinct from per-item stock availability (check_item_availability()).
// Modeled on the seasonal-pricing-rules CRUD directly above. Enforced at
// booking creation in routes/bookings.js via
// services/pricing.js:getBlackoutConflict(); GET here is intentionally
// public (no requireAuth) so the customer booking form can grey out /
// warn about closed dates before submitting.

router.get('/blackout-dates', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM blackout_dates ORDER BY start_date`
  );
  res.json(rows);
});

function validateBlackoutBody(body) {
  const { reason, start_date, end_date } = body;
  if (!reason || !start_date || !end_date) return 'reason, start_date, and end_date are required';
  if (new Date(end_date) < new Date(start_date)) return 'end_date must be on or after start_date';
  return null;
}

router.post('/blackout-dates', requireAuth, requireRole('admin'), async (req, res) => {
  const { reason, start_date, end_date } = req.body;
  const validationError = validateBlackoutBody(req.body);
  if (validationError) return res.status(400).json({ error: validationError });
  try {
    const { rows } = await pool.query(
      `INSERT INTO blackout_dates (reason, start_date, end_date, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [reason, start_date, end_date, req.user.linked_owner_id || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.code === '23514') return res.status(400).json({ error: 'end_date must be on or after start_date' });
    console.error(err);
    res.status(500).json({ error: 'Could not create blackout date' });
  }
});

// PATCH /settings/blackout-dates/:id - admin only. Also used to toggle
// is_active (deactivate without losing the date range, e.g. to reuse the
// same closure next year).
router.patch('/blackout-dates/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { reason, start_date, end_date, is_active } = req.body;
  try {
    const { rows } = await pool.query(
      `UPDATE blackout_dates SET
         reason = COALESCE($1, reason),
         start_date = COALESCE($2, start_date),
         end_date = COALESCE($3, end_date),
         is_active = COALESCE($4, is_active)
       WHERE id = $5 RETURNING *`,
      [reason, start_date, end_date, is_active, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Blackout date not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '23514') return res.status(400).json({ error: 'end_date must be on or after start_date' });
    console.error(err);
    res.status(500).json({ error: 'Could not update blackout date' });
  }
});

router.delete('/blackout-dates/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM blackout_dates WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Blackout date not found' });
  res.status(204).end();
});

// ---------- Payment QR codes (Phase 2, item #7) ----------
// Static personal/business GCash/Maya QR images shown on quotations/
// receipts - NOT a PayMongo/API integration. Payment confirmation still
// works exactly as before (customer submits proof via PATCH
// /bookings/:id/payment, admin reviews and marks it manually - see
// routes/bookings.js and routes/payments.js); this is only "where to send
// the money," not an automated payment/verification step.
//
// Images are stored under public/uploads/payment-qr/ (served by
// express.static in server.js), deliberately NOT the private uploads/
// directory used for payment proofs/condition photos - a customer viewing
// a pre-booking quotation may not be logged in yet, so the QR image must
// be reachable without auth.

const QR_UPLOAD_DIR = path.join(__dirname, '..', 'public', 'uploads', 'payment-qr');
if (!fs.existsSync(QR_UPLOAD_DIR)) fs.mkdirSync(QR_UPLOAD_DIR, { recursive: true });

const QR_ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
const QR_MAX_SIZE = 5 * 1024 * 1024; // 5MB - these are simple QR screenshots, not proof documents

const qrStorage = multer.diskStorage({
  destination: QR_UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).slice(0, 10);
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const qrUpload = multer({
  storage: qrStorage,
  limits: { fileSize: QR_MAX_SIZE },
  fileFilter: (req, file, cb) => {
    if (!QR_ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('QR image must be JPEG, PNG, or WebP'));
    }
    cb(null, true);
  },
});

// GET /settings/payment-qr-codes - public, active only. Used by the
// quotation/receipt renderer (and could be used by the booking form) to
// show customers where to pay.
router.get('/payment-qr-codes', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT * FROM payment_qr_codes WHERE is_active = true ORDER BY display_order, id`
  );
  res.json(rows);
});

// GET /settings/payment-qr-codes/all - admin only, includes inactive ones
// so a retired account's row can still be reactivated later instead of
// re-uploaded from scratch.
router.get('/payment-qr-codes/all', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(`SELECT * FROM payment_qr_codes ORDER BY display_order, id`);
  res.json(rows);
});

// POST /settings/payment-qr-codes - admin only, multipart/form-data:
// fields { provider, account_name, account_number, display_order } + file
// field "image".
router.post('/payment-qr-codes', requireAuth, requireRole('admin'), qrUpload.single('image'), async (req, res) => {
  const { provider, account_name, account_number, display_order } = req.body;
  if (!provider || !provider.trim()) {
    return res.status(400).json({ error: 'provider (e.g. "GCash" or "Maya") is required' });
  }
  if (!req.file) return res.status(400).json({ error: 'A QR image file is required' });

  const imageUrl = `/uploads/payment-qr/${req.file.filename}`;
  const { rows } = await pool.query(
    `INSERT INTO payment_qr_codes (provider, account_name, account_number, image_url, display_order)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [provider.trim(), account_name || null, account_number || null, imageUrl, Number(display_order) || 0]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'created_payment_qr', 'payment_qr_codes', $2, $3)`,
    [req.user.sub, rows[0].id, JSON.stringify({ provider: rows[0].provider })]
  );

  res.status(201).json(rows[0]);
});

// PATCH /settings/payment-qr-codes/:id - admin only. Text fields only
// (name/number/order/active toggle). To replace the image itself, upload a
// new QR code and delete the old one - simpler than diffing an old file on
// disk out from under a row that might still be mid-request elsewhere.
router.patch('/payment-qr-codes/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { provider, account_name, account_number, display_order, is_active } = req.body;
  const { rows } = await pool.query(
    `UPDATE payment_qr_codes SET
       provider = COALESCE($1, provider),
       account_name = COALESCE($2, account_name),
       account_number = COALESCE($3, account_number),
       display_order = COALESCE($4, display_order),
       is_active = COALESCE($5, is_active)
     WHERE id = $6 RETURNING *`,
    [provider, account_name, account_number, display_order, is_active, req.params.id]
  );
  if (!rows[0]) return res.status(404).json({ error: 'Payment QR code not found' });
  res.json(rows[0]);
});

// DELETE /settings/payment-qr-codes/:id - admin only. Removes the DB row
// and best-effort deletes the underlying image file (never blocks the
// response if the file is already gone).
router.delete('/payment-qr-codes/:id', requireAuth, requireRole('admin'), async (req, res) => {
  const { rows } = await pool.query(`DELETE FROM payment_qr_codes WHERE id = $1 RETURNING *`, [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: 'Payment QR code not found' });

  const filePath = path.join(QR_UPLOAD_DIR, path.basename(rows[0].image_url));
  fs.unlink(filePath, () => {}); // best-effort; ignore errors (e.g. already missing)

  res.status(204).end();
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
    management_fee_percent, business_lat, business_lng, business_address, max_delivery_radius_km,
    damage_report_window_hours, payment_instructions,
    registered_business_name, tin, dti_registration_number, bir_cor_number,
    receipt_authority_number, receipts_are_bir_registered, next_receipt_number,
    late_cancellation_fee_percent, no_show_fee_percent,
  } = req.body;

  // Same 0-100 sanity check as management_fee_percent below - these feed
  // directly into an auto-computed charge against a customer's deposit
  // (see routes/bookings.js PATCH /:id/status), so a bad value here would
  // silently over/under-charge every cancellation and no-show going forward.
  if (late_cancellation_fee_percent != null && (isNaN(late_cancellation_fee_percent) || late_cancellation_fee_percent < 0 || late_cancellation_fee_percent > 100)) {
    return res.status(400).json({ error: 'late_cancellation_fee_percent must be a number between 0 and 100' });
  }
  if (no_show_fee_percent != null && (isNaN(no_show_fee_percent) || no_show_fee_percent < 0 || no_show_fee_percent > 100)) {
    return res.status(400).json({ error: 'no_show_fee_percent must be a number between 0 and 100' });
  }

  if (next_receipt_number != null && (isNaN(next_receipt_number) || next_receipt_number < 1)) {
    return res.status(400).json({ error: 'next_receipt_number must be a positive number' });
  }

  // management_fee_percent (Randall's off-the-top cut before the investment
  // split) is validated to a sane 0-100 range here rather than left to the
  // DB, since a bad value here would silently distort every future
  // booking's earnings split.
  if (management_fee_percent != null && (isNaN(management_fee_percent) || management_fee_percent < 0 || management_fee_percent > 100)) {
    return res.status(400).json({ error: 'management_fee_percent must be a number between 0 and 100' });
  }
  if (business_lat != null && (isNaN(business_lat) || business_lat < -90 || business_lat > 90)) {
    return res.status(400).json({ error: 'business_lat must be a valid latitude (-90 to 90)' });
  }
  if (business_lng != null && (isNaN(business_lng) || business_lng < -180 || business_lng > 180)) {
    return res.status(400).json({ error: 'business_lng must be a valid longitude (-180 to 180)' });
  }
  if (max_delivery_radius_km != null && (isNaN(max_delivery_radius_km) || max_delivery_radius_km <= 0)) {
    return res.status(400).json({ error: 'max_delivery_radius_km must be a positive number' });
  }
  if (damage_report_window_hours != null && (isNaN(damage_report_window_hours) || damage_report_window_hours <= 0)) {
    return res.status(400).json({ error: 'damage_report_window_hours must be a positive number' });
  }
  // receipts_are_bir_registered is a compliance switch: only flip it on once
  // an Authority-to-Print or CAS/POS accreditation number has actually been
  // entered, so a printed "Official Receipt" label always has something
  // real backing it (see services/receipt.js).
  if (receipts_are_bir_registered === true) {
    const effectiveAuthorityNumber = receipt_authority_number != null
      ? receipt_authority_number
      : (await pool.query('SELECT receipt_authority_number FROM business_settings WHERE id = 1')).rows[0]?.receipt_authority_number;
    if (!effectiveAuthorityNumber) {
      return res.status(400).json({ error: 'Set receipt_authority_number (your BIR Authority-to-Print or CAS/POS accreditation number) before marking receipts as BIR-registered.' });
    }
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
       management_fee_percent = COALESCE($9, management_fee_percent),
       business_lat = COALESCE($10, business_lat),
       business_lng = COALESCE($11, business_lng),
       business_address = COALESCE($12, business_address),
       max_delivery_radius_km = COALESCE($13, max_delivery_radius_km),
       damage_report_window_hours = COALESCE($14, damage_report_window_hours),
       payment_instructions = COALESCE($15, payment_instructions),
       registered_business_name = COALESCE($16, registered_business_name),
       tin = COALESCE($17, tin),
       dti_registration_number = COALESCE($18, dti_registration_number),
       bir_cor_number = COALESCE($19, bir_cor_number),
       receipt_authority_number = COALESCE($20, receipt_authority_number),
       receipts_are_bir_registered = COALESCE($21, receipts_are_bir_registered),
       next_receipt_number = COALESCE($22, next_receipt_number),
       late_cancellation_fee_percent = COALESCE($23, late_cancellation_fee_percent),
       no_show_fee_percent = COALESCE($24, no_show_fee_percent),
       updated_at = now()
     WHERE id = 1 RETURNING *`,
    [deposit_percent, damage_deposit_amount, rental_window_hours, late_fee_per_hour,
     cleaning_fee_per_item, full_refund_days_before, partial_refund_days_before, partial_refund_percent,
     management_fee_percent, business_lat, business_lng, business_address || null, max_delivery_radius_km,
     damage_report_window_hours, payment_instructions,
     registered_business_name || null, tin || null, dti_registration_number || null, bir_cor_number || null,
     receipt_authority_number || null, receipts_are_bir_registered != null ? receipts_are_bir_registered : null,
     next_receipt_number || null, late_cancellation_fee_percent, no_show_fee_percent]
  );

  await pool.query(
    `INSERT INTO audit_log (user_id, action, target_table, target_id, details)
     VALUES ($1, 'updated_business_settings', 'business_settings', 1, $2)`,
    [req.user.sub, JSON.stringify(req.body)]
  );

  res.json(rows[0]);
});

// Resolves the shop/warehouse origin point: the DB pin (set via the admin
// Settings > Shop Location map) takes priority once it's been saved, with
// BUSINESS_LAT/BUSINESS_LNG in .env kept only as a fallback for anyone who
// hasn't opened that screen yet. Shared by both delivery-fee endpoints below
// so they never disagree about where "the shop" is.
async function resolveBusinessOrigin() {
  const { rows } = await pool.query(
    'SELECT business_lat, business_lng, max_delivery_radius_km FROM business_settings WHERE id = 1'
  );
  const s = rows[0] || {};
  const lat = s.business_lat != null ? Number(s.business_lat) : Number(process.env.BUSINESS_LAT);
  const lng = s.business_lng != null ? Number(s.business_lng) : Number(process.env.BUSINESS_LNG);
  const radiusKm = s.max_delivery_radius_km != null ? Number(s.max_delivery_radius_km) : 20;
  return { lat, lng, radiusKm };
}

// GET /settings/terms - renders the live Section 8 T&Cs text from current
// business_settings + item_types, for display before a booking is submitted.
// The exact string returned here is what routes/bookings.js snapshots onto
// the booking when the customer accepts it.
router.get('/terms', async (req, res) => {
  const { rows: settingsRows } = await pool.query('SELECT * FROM business_settings WHERE id = 1');
  const s = settingsRows[0];

  // Matches by substring rather than an exact name, so renaming an item
  // type (e.g. '6ft Table' -> '6ft Table (Lifetime foldable)') doesn't
  // silently break this text - same reasoning as routes/bookings.js's
  // totalTablesAndChairs check. Was previously an exact IN (...) match
  // that had gone stale after that exact rename and was quietly matching
  // zero rows.
  const { rows: itemRows } = await pool.query(
    `SELECT name, base_rental_rate FROM item_types WHERE name ILIKE '%table%' AND is_active = true`
  );
  const tableRates = itemRows
    .map((r) => `₱${r.base_rental_rate} for ${r.name.toLowerCase()}`)
    .join(', ');

  const text = `TERMS & CONDITIONS

1. Reservation & Payment
- A booking is only confirmed once the business accepts the order request, even if payment has been submitted.
- For DELIVERY bookings only: once your order is accepted, a deposit of ${s.deposit_percent}% is required to lock in the reservation; the balance is due on/before the event date.
- For PICKUP bookings: no deposit is required - pickup is free of charge, and full payment is settled at pickup/return.
- No damage deposit is collected.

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

4. Damage, Loss & Cleaning
- Minor wear (light scuffs) incurs no charge.
- Repairable damage is charged at cost of repair; lost or irreparable items are charged at full replacement cost (${tableRates || 'current rate per item type'}).
- Items returned dirty/stained incur a cleaning fee of ₱${s.cleaning_fee_per_item} per item.

5. Cancellation & Refunds
- Cancellations or reschedules made ${s.full_refund_days_before}+ day(s) before the event/delivery date: full refund of deposit.
- Cancellations made within ${s.full_refund_days_before} day of the event/delivery, or no-shows: no refund.
- If the booking request is declined, any deposit already paid is refunded in full.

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