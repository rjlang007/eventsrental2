const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');

// All reports are admin-only per the permissions matrix (Section L).
router.use(requireAuth, requireRole('admin'));

// GET /reports/revenue-by-owner?from=&to=
router.get('/revenue-by-owner', async (req, res) => {
  const { from, to } = req.query;
  const { rows } = await pool.query(
    `SELECT o.name AS owner_name, o.id AS owner_id, o.investment_percent,
            COALESCE(SUM(e.investment_share_amount), 0) AS investment_share_total,
            COALESCE(SUM(e.management_fee_amount), 0) AS management_fee_total,
            COALESCE(SUM(e.net_amount), 0) AS net,
            COUNT(DISTINCT e.booking_id) AS bookings_count
     FROM owners o
     LEFT JOIN earnings e ON e.owner_id = o.id
     LEFT JOIN bookings b ON b.id = e.booking_id
       AND ($1::date IS NULL OR b.event_date >= $1)
       AND ($2::date IS NULL OR b.event_date <= $2)
     GROUP BY o.id, o.name
     ORDER BY net DESC`,
    [from || null, to || null]
  );
  res.json(rows);
});

// GET /reports/most-rented-items
router.get('/most-rented-items', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT it.name AS item_type, SUM(bi.quantity) AS total_quantity_rented,
            SUM(bi.rate_used * bi.quantity * bi.days_rented) AS total_revenue
     FROM booking_items bi
     JOIN item_types it ON it.id = bi.item_type_id
     JOIN bookings b ON b.id = bi.booking_id
     WHERE b.status = 'completed'
     GROUP BY it.name
     ORDER BY total_quantity_rented DESC`
  );
  res.json(rows);
});

// GET /reports/busiest-months
router.get('/busiest-months', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT to_char(event_date, 'YYYY-MM') AS month, COUNT(*) AS bookings_count,
            COALESCE(SUM(total_due), 0) AS total_revenue
     FROM bookings
     WHERE status = 'completed'
     GROUP BY month
     ORDER BY month DESC`
  );
  res.json(rows);
});

// GET /reports/customer-retention — repeat vs one-time customers
router.get('/customer-retention', async (req, res) => {
  const { rows } = await pool.query(
    `SELECT
        COUNT(*) FILTER (WHERE completed_count = 1) AS one_time_customers,
        COUNT(*) FILTER (WHERE completed_count > 1) AS repeat_customers,
        ROUND(AVG(completed_count), 2) AS avg_completed_bookings
     FROM (
       SELECT customer_id, COUNT(*) AS completed_count
       FROM bookings WHERE status = 'completed'
       GROUP BY customer_id
     ) sub`
  );
  res.json(rows[0]);
});

// GET /reports/expense-vs-profit?from=&to=
router.get('/expense-vs-profit', async (req, res) => {
  const { from, to } = req.query;
  const revenueResult = await pool.query(
    `SELECT COALESCE(SUM(total_due), 0) AS total_revenue
     FROM bookings
     WHERE status = 'completed'
       AND ($1::date IS NULL OR event_date >= $1)
       AND ($2::date IS NULL OR event_date <= $2)`,
    [from || null, to || null]
  );
  const expenseResult = await pool.query(
    `SELECT COALESCE(SUM(amount), 0) AS total_expenses
     FROM expenses
     WHERE ($1::date IS NULL OR expense_date >= $1)
       AND ($2::date IS NULL OR expense_date <= $2)`,
    [from || null, to || null]
  );

  const totalRevenue = Number(revenueResult.rows[0].total_revenue);
  const totalExpenses = Number(expenseResult.rows[0].total_expenses);

  res.json({
    total_revenue: totalRevenue,
    total_expenses: totalExpenses,
    net_profit: totalRevenue - totalExpenses,
  });
});

// GET /reports/win-back?months=3
// Past customers worth reaching out to: at least one real (non-cancelled,
// non-rejected) booking on file, but the most recent one was more than
// `months` ago. Sorted oldest-last-booking-first so the coldest leads —
// the ones most worth a "we miss you" nudge — are at the top.
router.get('/win-back', async (req, res) => {
  const months = Number(req.query.months) || 3;
  if (months <= 0) return res.status(400).json({ error: 'months must be a positive number' });

  const { rows } = await pool.query(
    `SELECT
       c.id AS customer_id,
       c.name,
       c.email,
       c.contact_number,
       MAX(b.event_date) AS last_booking_date,
       COUNT(b.id) AS total_bookings
     FROM customers c
     JOIN bookings b ON b.customer_id = c.id AND b.status NOT IN ('cancelled', 'rejected')
     GROUP BY c.id, c.name, c.email, c.contact_number
     HAVING MAX(b.event_date) < CURRENT_DATE - ($1 || ' months')::interval
     ORDER BY last_booking_date ASC`,
    [months]
  );
  res.json({ months, customers: rows });
});

// GET /reports/item-utilization?from=&to=
// Which tables/chairs/etc. sit idle vs. are booked constantly — meant to
// guide the next purchase (a type sitting at 90%+ needs more stock; one at
// 5% probably doesn't need another batch). "Utilization" = booked unit-days
// (quantity × days_rented, summed across every booking that actually held
// stock — confirmed/ongoing/completed, not rejected/cancelled) divided by
// the theoretical maximum (units currently owned × days in the period).
// Defaults to the trailing 90 days when no range is given.
router.get('/item-utilization', async (req, res) => {
  const toDate = req.query.to ? new Date(req.query.to) : new Date();
  const fromDate = req.query.from ? new Date(req.query.from) : new Date(toDate.getTime() - 90 * 24 * 60 * 60 * 1000);
  const periodDays = Math.max(1, Math.round((toDate - fromDate) / (24 * 60 * 60 * 1000)) + 1);
  const fromStr = fromDate.toISOString().slice(0, 10);
  const toStr = toDate.toISOString().slice(0, 10);

  const { rows } = await pool.query(
    `WITH owned AS (
       SELECT b.item_type_id, COUNT(*) AS units_owned
       FROM inventory_units u JOIN inventory_batches b ON b.id = u.batch_id
       WHERE u.status != 'retired'
       GROUP BY b.item_type_id
     ),
     booked AS (
       SELECT bi.item_type_id,
              SUM(bi.quantity * bi.days_rented) AS booked_unit_days,
              COUNT(DISTINCT bi.booking_id) AS booking_count
       FROM booking_items bi
       JOIN bookings b ON b.id = bi.booking_id
       WHERE b.status IN ('confirmed', 'ongoing', 'completed')
         AND b.event_date BETWEEN $1 AND $2
       GROUP BY bi.item_type_id
     )
     SELECT it.id AS item_type_id, it.name,
            COALESCE(o.units_owned, 0) AS units_owned,
            COALESCE(bk.booked_unit_days, 0) AS booked_unit_days,
            COALESCE(bk.booking_count, 0) AS booking_count
     FROM item_types it
     LEFT JOIN owned o ON o.item_type_id = it.id
     LEFT JOIN booked bk ON bk.item_type_id = it.id
     ORDER BY it.name`,
    [fromStr, toStr]
  );

  const results = rows.map((r) => ({
    ...r,
    period_days: periodDays,
    utilization_percent: r.units_owned > 0
      ? Math.round((Number(r.booked_unit_days) / (Number(r.units_owned) * periodDays)) * 1000) / 10
      : null,
  })).sort((a, b) => (b.utilization_percent ?? -1) - (a.utilization_percent ?? -1));

  res.json({ from: fromStr, to: toStr, period_days: periodDays, items: results });
});

// GET /reports/profit-by-event?from=&to=&limit=
// Per-booking profit breakdown for completed bookings: revenue (order_gross),
// operational cost (delivery/labor/fuel/etc.), and the resulting profit
// (adjusted_gross) — the shared pool BEFORE the management fee / investment
// split, i.e. "what this job actually made before anyone got paid out of
// it." Reuses the earnings rows already written by services/earnings.js at
// completion time (order_gross/operational_cost/adjusted_gross are
// identical across every owner's row for a booking) rather than
// recomputing anything, and adds each booking's late/cleaning fee income
// separately since that's Randall's personal income, not part of the
// shared pool. Sorted worst-margin-first by default, so the jobs worth a
// second look (bloated delivery cost, expensive add-on stock, etc.) surface
// at the top.
router.get('/profit-by-event', async (req, res) => {
  const { from, to, limit } = req.query;
  const { rows } = await pool.query(
    `SELECT
       b.id AS booking_id,
       b.event_date,
       c.name AS customer_name,
       e.order_gross AS revenue,
       e.operational_cost,
       e.adjusted_gross AS profit,
       CASE WHEN e.order_gross > 0 THEN ROUND((e.adjusted_gross / e.order_gross) * 100, 1) ELSE NULL END AS margin_percent,
       COALESCE(b.late_fee_amount, 0) + COALESCE(b.cleaning_fee_amount, 0) AS personal_fee_income
     FROM bookings b
     JOIN customers c ON c.id = b.customer_id
     JOIN (
       -- One row per booking (order_gross/operational_cost/adjusted_gross
       -- are the same across every owner's investment_share row for that
       -- booking — see services/earnings.js — so DISTINCT ON collapses
       -- the multi-owner fan-out back down to one row per job).
       SELECT DISTINCT ON (booking_id) booking_id, order_gross, operational_cost, adjusted_gross
       FROM earnings
       WHERE entry_type = 'investment_share'
       ORDER BY booking_id, id
     ) e ON e.booking_id = b.id
     WHERE b.status = 'completed'
       AND ($1::date IS NULL OR b.event_date >= $1)
       AND ($2::date IS NULL OR b.event_date <= $2)
     ORDER BY margin_percent ASC NULLS LAST, b.event_date DESC
     LIMIT $3`,
    [from || null, to || null, Number(limit) > 0 ? Number(limit) : 100]
  );
  res.json(rows);
});

// GET /reports/summary?period=daily|weekly|monthly|annual&from=&to=
// One-stop rollup across revenue, bookings, expenses, and owner earnings,
// bucketed by the requested period. `from`/`to` are optional ISO dates to
// limit the range (defaults to the last 12 buckets' worth of history).
const PERIOD_TRUNC = {
  daily: 'day',
  weekly: 'week',
  monthly: 'month',
  annual: 'year',
};

router.get('/summary', async (req, res) => {
  const period = req.query.period || 'monthly';
  const trunc = PERIOD_TRUNC[period];
  if (!trunc) {
    return res.status(400).json({ error: `period must be one of ${Object.keys(PERIOD_TRUNC).join(', ')}` });
  }
  const { from, to } = req.query;

  try {
    // Revenue + bookings count, bucketed by completed booking's event_date.
    const { rows: revenueRows } = await pool.query(
      `SELECT date_trunc('${trunc}', event_date) AS bucket,
              COUNT(*) AS bookings_count,
              COALESCE(SUM(total_due), 0) AS revenue
       FROM bookings
       WHERE status = 'completed'
         AND ($1::date IS NULL OR event_date >= $1)
         AND ($2::date IS NULL OR event_date <= $2)
       GROUP BY bucket
       ORDER BY bucket DESC`,
      [from || null, to || null]
    );

    // Expenses, bucketed by expense_date.
    const { rows: expenseRows } = await pool.query(
      `SELECT date_trunc('${trunc}', expense_date) AS bucket,
              COALESCE(SUM(amount), 0) AS expenses
       FROM expenses
       WHERE ($1::date IS NULL OR expense_date >= $1)
         AND ($2::date IS NULL OR expense_date <= $2)
       GROUP BY bucket
       ORDER BY bucket DESC`,
      [from || null, to || null]
    );

    // Owner earnings (net payout across all owners combined), bucketed by
    // the booking's event_date via the earnings->bookings join.
    const { rows: earningsRows } = await pool.query(
      `SELECT date_trunc('${trunc}', b.event_date) AS bucket,
              COALESCE(SUM(e.net_amount), 0) AS owner_earnings
       FROM earnings e
       JOIN bookings b ON b.id = e.booking_id
       WHERE ($1::date IS NULL OR b.event_date >= $1)
         AND ($2::date IS NULL OR b.event_date <= $2)
       GROUP BY bucket
       ORDER BY bucket DESC`,
      [from || null, to || null]
    );

    // Merge the three series by bucket into one row per period.
    const byBucket = new Map();
    const bucketKey = (d) => new Date(d).toISOString();

    for (const r of revenueRows) {
      byBucket.set(bucketKey(r.bucket), {
        period: r.bucket,
        bookings_count: Number(r.bookings_count),
        revenue: Number(r.revenue),
        expenses: 0,
        owner_earnings: 0,
      });
    }
    for (const r of expenseRows) {
      const key = bucketKey(r.bucket);
      const existing = byBucket.get(key) || {
        period: r.bucket,
        bookings_count: 0,
        revenue: 0,
        expenses: 0,
        owner_earnings: 0,
      };
      existing.expenses = Number(r.expenses);
      byBucket.set(key, existing);
    }
    for (const r of earningsRows) {
      const key = bucketKey(r.bucket);
      const existing = byBucket.get(key) || {
        period: r.bucket,
        bookings_count: 0,
        revenue: 0,
        expenses: 0,
        owner_earnings: 0,
      };
      existing.owner_earnings = Number(r.owner_earnings);
      byBucket.set(key, existing);
    }

    const buckets = Array.from(byBucket.values())
      .map((b) => ({ ...b, net_profit: round2(b.revenue - b.expenses) }))
      .sort((a, b) => new Date(b.period) - new Date(a.period));

    res.json({ period, buckets });
  } catch (err) {
    console.error('Summary report failed:', err);
    res.status(500).json({ error: 'Failed to generate summary report' });
  }
});

function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

module.exports = router;