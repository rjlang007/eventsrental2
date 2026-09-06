// Shared pricing helpers used by BOTH services/quotation.js (customer
// preview + admin official quotation) and routes/bookings.js (actual
// booking creation). Keeping this logic in one place is intentional —
// bookings.js currently runs its own independent subtotal calculation
// rather than calling calculateQuotation(), so any rule that should affect
// what a customer is actually charged has to be wired into both call
// sites. Importing the same helper into both keeps them from silently
// drifting apart.

// Returns the seasonal surcharge that applies to a given event_date, as of
// right now, evaluated against itemSubtotal. Accepts either the shared
// pool or a client already inside a transaction (bookings.js holds row
// locks during booking creation, so it needs to run this on its own
// client).
//
// Rules can be 'percent' (a % of itemSubtotal) or 'flat' (a fixed peso
// amount). If more than one active rule's date range covers event_date,
// the rule with the LARGEST computed peso amount for this subtotal wins —
// not just the highest percent — since a flat P500 fee and a 10% surcharge
// aren't directly comparable without knowing the subtotal first. Rules are
// never stacked/summed, which avoids silently double-charging a customer
// whose event happens to fall inside two overlapping promo/peak windows
// (e.g. "Wedding Season" and "Christmas Week").
async function getSeasonalSurcharge(dbClient, eventDate, itemSubtotal = 0) {
  const empty = { percent: 0, amount: 0, type: 'percent', rule_id: null, rule_name: null };
  if (!eventDate) return empty;

  const { rows } = await dbClient.query(
    `SELECT id, name, surcharge_type, surcharge_percent, surcharge_amount
     FROM seasonal_pricing_rules
     WHERE is_active = true
       AND start_date <= $1::date
       AND end_date >= $1::date`,
    [eventDate]
  );
  if (rows.length === 0) return empty;

  const subtotal = Number(itemSubtotal) || 0;
  let best = null;
  let bestAmount = -1;
  for (const rule of rows) {
    const isFlat = rule.surcharge_type === 'flat';
    const computedAmount = isFlat
      ? Number(rule.surcharge_amount) || 0
      : round2(subtotal * (Number(rule.surcharge_percent) / 100));
    if (computedAmount > bestAmount) {
      bestAmount = computedAmount;
      best = rule;
    }
  }
  if (!best) return empty;

  const isFlat = best.surcharge_type === 'flat';
  return {
    percent: isFlat ? 0 : Number(best.surcharge_percent) || 0,
    amount: round2(bestAmount),
    type: best.surcharge_type,
    rule_id: best.id,
    rule_name: best.name,
  };
}

// Backwards-compatible helper for any caller that only ever cared about
// the percent-based case. New code should call getSeasonalSurcharge above.
async function getSeasonalSurchargePercent(dbClient, eventDate) {
  const surcharge = await getSeasonalSurcharge(dbClient, eventDate, 0);
  return surcharge.type === 'percent' ? surcharge.percent : 0;
}

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

// Returns whether a given event_date falls inside an ACTIVE blackout range
// (see db/migrations/028_blackout_dates.sql) — a business-wide "we're
// closed" window (warehouse move, holiday, fleet maintenance, etc.),
// separate from per-item stock availability. If more than one active range
// covers the date, the earliest-starting one is reported (arbitrary but
// deterministic — only one reason is ever shown to the customer).
async function getBlackoutConflict(dbClient, eventDate) {
  if (!eventDate) return { blocked: false, reason: null, id: null, start_date: null, end_date: null };

  const { rows } = await dbClient.query(
    `SELECT id, reason, start_date, end_date
     FROM blackout_dates
     WHERE is_active = true
       AND start_date <= $1::date
       AND end_date >= $1::date
     ORDER BY start_date ASC
     LIMIT 1`,
    [eventDate]
  );
  if (rows.length === 0) return { blocked: false, reason: null, id: null, start_date: null, end_date: null };

  const rule = rows[0];
  return { blocked: true, reason: rule.reason, id: rule.id, start_date: rule.start_date, end_date: rule.end_date };
}

module.exports = { getSeasonalSurcharge, getSeasonalSurchargePercent, getBlackoutConflict };
