// Capacity-planning helpers for guest-count suggestion rules.
//
// The original guest-count suggester only ever answered one question:
// "for N guests, how many of each item should I suggest?" That's the
// ratio math in routes/settings.js (suggested_quantity per item type).
// This file adds the two other questions a real caterer/rental business
// actually needs answered day to day:
//
//   1. SPACE: "for N guests, how much floor space will the setup need?"
//      and the reverse, "this venue is X sqm - how many guests fit?"
//      Driven by the optional guest_count_rules.space_sqm_per_unit column
//      (migration 010). Item types that don't define it (linens, small
//      decor) simply don't contribute to the footprint total.
//
//   2. STOCK CEILING: "given what's actually sitting in the warehouse (or
//      what's still free on a specific date), what's the MOST guests we
//      can currently say yes to?" This is the number that actually
//      matters for sales conversations - the ratio math can suggest 15
//      round tables for 120 guests, but if you only own 10, that's the
//      real ceiling, not 120 guests.
//
// Both are pure functions over the rules array + a stock lookup, so they
// stay easy to unit-test and don't duplicate query logic already living
// in services/availability.js.

const pool = require('../db/pool');

// Suggested quantity for one rule at a given guest count - the same
// ceil(ratio) + buffer, floored at minimum, math used by the
// /settings/guest-count-suggestion endpoint. Centralized here so the
// space/stock calculations below always agree with what the endpoint
// actually suggests.
function suggestedQuantityFor(rule, guestCount) {
  const ratioQuantity = Math.ceil(guestCount * Number(rule.ratio_per_guest)) + Number(rule.buffer_quantity || 0);
  return Math.max(ratioQuantity, Number(rule.minimum_quantity || 0));
}

// Total setup footprint (sqm) for a guest count, using ONLY the rules
// that define space_sqm_per_unit. Returns null if no rule in the set
// defines a footprint at all (so callers can distinguish "0 sqm" from
// "we don't know - nobody's filled in space_sqm_per_unit yet").
function estimateSpaceSqm(rules, guestCount) {
  const spaceRules = rules.filter((r) => r.space_sqm_per_unit != null);
  if (spaceRules.length === 0) return null;
  let total = 0;
  const breakdown = [];
  for (const rule of spaceRules) {
    const qty = suggestedQuantityFor(rule, guestCount);
    const sqm = qty * Number(rule.space_sqm_per_unit);
    total += sqm;
    breakdown.push({ item_type_id: rule.item_type_id, item_type_name: rule.item_type_name, quantity: qty, sqm: round2(sqm) });
  }
  return { total_sqm: round2(total), breakdown };
}

// Reverse of the above: "this venue has venueSqm of usable floor space -
// what's the largest guest count whose footprint still fits?" Footprint
// grows monotonically with guest count (ceil() and buffer/minimum are all
// non-decreasing), so a binary search over a generous guest-count range is
// both correct and fast - no need to hand-solve the ceiling/buffer algebra.
function maxGuestsBySpace(rules, venueSqm) {
  const spaceRules = rules.filter((r) => r.space_sqm_per_unit != null);
  if (spaceRules.length === 0) return null;
  const fits = (guests) => estimateSpaceSqm(spaceRules, guests).total_sqm <= venueSqm;
  if (!fits(1)) return 0;
  let lo = 1;
  let hi = 5000; // generous ceiling for a backyard-event-rental business
  while (fits(hi) && hi < 200000) hi *= 2;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// The stock ceiling: given a stock count per item_type_id (either total
// owned-and-usable, or remaining-for-a-specific-date - caller decides
// which by how it builds stockByItemTypeId), find the largest guest count
// every rule can still support, and identify the bottleneck item.
//
// For a single rule: suggested_quantity(g) = max(ceil(g*ratio)+buffer, min).
// The largest g this rule supports at a given stock level:
//   - if stock < minimum_quantity: this item can't even cover the floor
//     for a 1-guest event, so it supports 0 guests.
//   - otherwise: ceil(g*ratio) <= stock-buffer  =>  g <= (stock-buffer)/ratio,
//     so the largest integer g is floor((stock-buffer)/ratio).
function maxGuestsByStock(rules, stockByItemTypeId) {
  let overallMax = Infinity;
  const breakdown = [];
  for (const rule of rules) {
    const stock = Number(stockByItemTypeId[rule.item_type_id] ?? 0);
    const ratio = Number(rule.ratio_per_guest);
    const buffer = Number(rule.buffer_quantity || 0);
    const minimum = Number(rule.minimum_quantity || 0);
    let maxForItem;
    if (stock < minimum) {
      maxForItem = 0;
    } else {
      maxForItem = Math.max(0, Math.floor((stock - buffer) / ratio));
    }
    breakdown.push({ item_type_id: rule.item_type_id, item_type_name: rule.item_type_name, stock, max_guests: maxForItem });
    if (maxForItem < overallMax) overallMax = maxForItem;
  }
  const bottleneck = breakdown.reduce((worst, b) => (worst == null || b.max_guests < worst.max_guests ? b : worst), null);
  return {
    max_guests: rules.length ? overallMax : null,
    bottleneck_item_type_name: bottleneck ? bottleneck.item_type_name : null,
    breakdown: breakdown.sort((a, b) => a.max_guests - b.max_guests),
  };
}

// Total owned-and-usable stock per item_type_id across ALL guest-count
// rule item types (status not damaged/retired - same definition used by
// check_item_availability() in migration 001, so this stays consistent
// with the per-date availability checks elsewhere in the app). This is
// the "if nothing were booked, what's our absolute ceiling" number.
async function getTotalUsableStockByItemType(itemTypeIds) {
  if (itemTypeIds.length === 0) return {};
  const { rows } = await pool.query(
    `SELECT ib.item_type_id, COUNT(*)::int AS stock
     FROM inventory_units iu
     JOIN inventory_batches ib ON iu.batch_id = ib.id
     WHERE ib.item_type_id = ANY($1::int[])
       AND iu.status NOT IN ('damaged', 'retired')
     GROUP BY ib.item_type_id`,
    [itemTypeIds]
  );
  const map = {};
  for (const r of rows) map[r.item_type_id] = r.stock;
  return map;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

module.exports = { suggestedQuantityFor, estimateSpaceSqm, maxGuestsBySpace, maxGuestsByStock, getTotalUsableStockByItemType };
