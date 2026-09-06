// Quotation / receipt engine — the single source of truth for pricing math.
// Both the customer-facing live preview (before booking) and the admin's
// official quotation/invoice call THIS function, so the numbers a customer
// sees while browsing can never drift from what admin later bills.
//
// Does not write to the database — pure calculation from inputs, so it's
// equally usable for a "quote before you commit" preview and a "receipt
// after you paid" document.

const pool = require('../db/pool');
const { getSeasonalSurcharge } = require('./pricing');

/**
 * @param {object} input
 * @param {Array<{item_type_id:number, quantity:number, days_rented?:number}>} input.items
 * @param {Array<{addon_id:number, quantity?:number}>} [input.addons]
 * @param {string} input.fulfillment_method   'pickup' | 'delivery'
 * @param {number} [input.delivery_zone_id]   required if fulfillment_method === 'delivery'
 * @param {number} [input.delivery_km]        distance for per-km delivery fee calc
 * @param {string} [input.voucher_code]
 * @param {number} [input.customer_id]        needed to validate voucher ownership
 * @param {string} [input.event_date]         used to look up seasonal/peak surcharge rules
 * @returns {Promise<object>} full breakdown, see shape below
 */
async function calculateQuotation(input) {
  const {
    items = [],
    addons = [],
    fulfillment_method = 'pickup',
    delivery_zone_id = null,
    delivery_km = 0,
    voucher_code = null,
    customer_id = null,
    event_date = null,
  } = input;

  if (items.length === 0) {
    const err = new Error('At least one item is required for a quotation');
    err.code = 'EMPTY_QUOTATION';
    throw err;
  }

  // --- Item line items ---------------------------------------------------
  const itemTypeIds = items.map((i) => i.item_type_id);
  const { rows: itemTypeRows } = await pool.query(
    `SELECT id, name, base_rental_rate FROM item_types WHERE id = ANY($1) AND is_active = true`,
    [itemTypeIds]
  );
  const itemTypeMap = new Map(itemTypeRows.map((r) => [r.id, r]));

  const itemLines = items.map((line) => {
    const itemType = itemTypeMap.get(line.item_type_id);
    if (!itemType) {
      const err = new Error(`Unknown item_type_id: ${line.item_type_id}`);
      err.code = 'INVALID_ITEM_TYPE';
      throw err;
    }
    const days = line.days_rented || 1;
    const rate = Number(itemType.base_rental_rate);
    const lineTotal = rate * line.quantity * days;
    return {
      item_type_id: itemType.id,
      name: itemType.name,
      quantity: line.quantity,
      days_rented: days,
      rate_used: rate,
      line_total: round2(lineTotal),
    };
  });
  const itemSubtotal = round2(itemLines.reduce((s, l) => s + l.line_total, 0));

  // --- Seasonal / peak pricing surcharge ---------------------------------
  // Applies only to the item rental subtotal (not add-ons or delivery) —
  // see services/pricing.js for the "largest computed amount wins, not
  // stacked" rule (a rule can be a % of the item subtotal or a flat fee).
  const seasonalSurcharge = await getSeasonalSurcharge(pool, event_date, itemSubtotal);
  const seasonalSurchargePercent = seasonalSurcharge.percent;
  const seasonalSurchargeAmount = seasonalSurcharge.amount;

  // --- Add-on line items ---------------------------------------------------
  let addonLines = [];
  let addonSubtotal = 0;
  if (addons.length > 0) {
    const addonIds = addons.map((a) => a.addon_id);
    const { rows: addonRows } = await pool.query(
      `SELECT id, name, rate FROM addons WHERE id = ANY($1) AND is_active = true`,
      [addonIds]
    );
    const addonMap = new Map(addonRows.map((r) => [r.id, r]));

    addonLines = addons.map((line) => {
      const addon = addonMap.get(line.addon_id);
      if (!addon) {
        const err = new Error(`Unknown or unavailable addon_id: ${line.addon_id}`);
        err.code = 'INVALID_ADDON';
        throw err;
      }
      const qty = line.quantity || 1;
      const rate = Number(addon.rate);
      const lineTotal = rate * qty;
      return {
        addon_id: addon.id,
        name: addon.name,
        quantity: qty,
        rate_used: rate,
        line_total: round2(lineTotal),
      };
    });
    addonSubtotal = round2(addonLines.reduce((s, l) => s + l.line_total, 0));
  }

  // --- Delivery fee ---------------------------------------------------
  let deliveryFee = 0;
  let deliveryZoneName = null;
  if (fulfillment_method === 'delivery') {
    if (!delivery_zone_id) {
      const err = new Error('delivery_zone_id is required when fulfillment_method is "delivery"');
      err.code = 'MISSING_DELIVERY_ZONE';
      throw err;
    }
    const { rows: zoneRows } = await pool.query(
      `SELECT zone_name, base_fee, per_km_rate, max_km FROM delivery_zones WHERE id = $1`,
      [delivery_zone_id]
    );
    if (zoneRows.length === 0) {
      const err = new Error(`Unknown delivery_zone_id: ${delivery_zone_id}`);
      err.code = 'INVALID_DELIVERY_ZONE';
      throw err;
    }
    const zone = zoneRows[0];
    deliveryZoneName = zone.zone_name;
    const km = Math.min(delivery_km, zone.max_km || delivery_km);
    deliveryFee = round2(Number(zone.base_fee) + Number(zone.per_km_rate) * km);
  }

  // --- Voucher discount ---------------------------------------------------
  let voucherDiscount = 0;
  let voucherApplied = null;
  if (voucher_code) {
    const { rows: voucherRows } = await pool.query(
      `SELECT id, code, discount_percent, is_used, expires_at, customer_id
       FROM vouchers WHERE code = $1`,
      [voucher_code]
    );
    if (voucherRows.length === 0) {
      const err = new Error(`Voucher code not found: ${voucher_code}`);
      err.code = 'INVALID_VOUCHER';
      throw err;
    }
    const voucher = voucherRows[0];
    if (voucher.is_used) {
      const err = new Error('This voucher has already been used');
      err.code = 'VOUCHER_USED';
      throw err;
    }
    if (voucher.expires_at && new Date(voucher.expires_at) < new Date()) {
      const err = new Error('This voucher has expired');
      err.code = 'VOUCHER_EXPIRED';
      throw err;
    }
    if (voucher.customer_id && customer_id && voucher.customer_id !== customer_id) {
      const err = new Error('This voucher is not valid for this customer');
      err.code = 'VOUCHER_WRONG_CUSTOMER';
      throw err;
    }
    const discountBase = itemSubtotal + addonSubtotal; // delivery fee not discounted
    voucherDiscount = round2(discountBase * (Number(voucher.discount_percent) / 100));
    voucherApplied = { code: voucher.code, discount_percent: Number(voucher.discount_percent) };
  }

  // --- Business settings (deposit rule) ---------------------------------------------------
  const { rows: settingsRows } = await pool.query(
    `SELECT deposit_percent, damage_deposit_amount FROM business_settings WHERE id = 1`
  );
  const settings = settingsRows[0];

  const grandTotal = round2(itemSubtotal + seasonalSurchargeAmount + addonSubtotal + deliveryFee - voucherDiscount);

  // Per your business rule: the 50% deposit rule only applies to delivery
  // bookings — pickup is free and doesn't require a deposit.
  const depositRequired =
    fulfillment_method === 'delivery'
      ? round2(grandTotal * (Number(settings.deposit_percent) / 100))
      : 0;

  const damageDeposit = Number(settings.damage_deposit_amount) || 0;
  const balanceDue = round2(grandTotal - depositRequired);

  return {
    items: itemLines,
    addons: addonLines,
    item_subtotal: itemSubtotal,
    seasonal_surcharge_percent: seasonalSurchargePercent,
    seasonal_surcharge_amount: seasonalSurchargeAmount,
    seasonal_surcharge_type: seasonalSurcharge.type,
    seasonal_surcharge_rule_name: seasonalSurcharge.rule_name,
    addon_subtotal: addonSubtotal,
    fulfillment_method,
    delivery: fulfillment_method === 'delivery'
      ? { zone_id: delivery_zone_id, zone_name: deliveryZoneName, km: delivery_km, fee: deliveryFee }
      : null,
    voucher: voucherApplied,
    voucher_discount: voucherDiscount,
    damage_deposit: damageDeposit,
    grand_total: grandTotal,
    deposit_required: depositRequired,
    balance_due: balanceDue,
    generated_at: new Date().toISOString(),
  };
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

module.exports = { calculateQuotation };