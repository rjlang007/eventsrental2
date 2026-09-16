// Dashboard data aggregation - one query set per role, each scoped to what
// that role actually needs to act on today. Pure read queries; no writes.

const pool = require('../db/pool');

const LOW_STOCK_THRESHOLD = 5; // usable units remaining before flagging - tune as needed

/**
 * Admin dashboard: today's deliveries, pending approvals, low stock,
 * unpaid balances, unresolved damage reports.
 */
async function getAdminDashboard() {
  const [today, pending, lowStock, unpaid, damage] = await Promise.all([
    pool.query(
      `SELECT b.id, c.name AS customer_name, b.delivery_address, b.start_time, b.status
       FROM bookings b
       JOIN customers c ON c.id = b.customer_id
       WHERE b.fulfillment_method = 'delivery'
         AND b.event_date = CURRENT_DATE
         AND b.status IN ('confirmed', 'ongoing')
       ORDER BY b.start_time ASC NULLS LAST`
    ),
    pool.query(
      `SELECT b.id, c.name AS customer_name, b.event_date, b.subtotal
       FROM bookings b
       JOIN customers c ON c.id = b.customer_id
       WHERE b.status = 'pending_review'
       ORDER BY b.event_date ASC`
    ),
    pool.query(
      `SELECT it.id, it.name, COUNT(iu.id) AS usable_units
       FROM item_types it
       JOIN inventory_batches ib ON ib.item_type_id = it.id
       JOIN inventory_units iu ON iu.batch_id = ib.id AND iu.status NOT IN ('damaged', 'retired')
       GROUP BY it.id, it.name
       HAVING COUNT(iu.id) < $1
       ORDER BY usable_units ASC`,
      [LOW_STOCK_THRESHOLD]
    ),
    pool.query(
      `SELECT b.id, c.name AS customer_name, b.event_date,
              (COALESCE(b.subtotal,0) + COALESCE(b.delivery_fee,0) + COALESCE(b.labor_fee,0) - COALESCE(b.deposit_paid,0)) AS balance_due
       FROM bookings b
       JOIN customers c ON c.id = b.customer_id
       WHERE b.payment_status IN ('unpaid', 'refund_pending')
         AND b.status NOT IN ('rejected', 'cancelled')
       ORDER BY b.event_date ASC`
    ),
    pool.query(
      `SELECT dr.id, dr.booking_id, dr.description, iu.unit_code
       FROM damage_reports dr
       LEFT JOIN inventory_units iu ON iu.id = dr.inventory_unit_id
       WHERE dr.charge_amount IS NULL
       ORDER BY dr.id DESC`
    ),
  ]);

  return {
    today_deliveries: today.rows,
    pending_approvals: pending.rows,
    low_stock: lowStock.rows,
    unpaid_balances: unpaid.rows,
    pending_damage_reports: damage.rows,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Owner dashboard: their own inventory utilization and earnings summary.
 * Scoped by owner_id - never shows other owners' data.
 */
async function getOwnerDashboard(ownerId) {
  const [inventory, earnings] = await Promise.all([
    pool.query(
      `SELECT it.name, COUNT(iu.id) AS total_units,
              COUNT(iu.id) FILTER (WHERE iu.status = 'rented') AS currently_rented
       FROM inventory_batches ib
       JOIN item_types it ON it.id = ib.item_type_id
       LEFT JOIN inventory_units iu ON iu.batch_id = ib.id
       WHERE ib.owner_id = $1
       GROUP BY it.name`,
      [ownerId]
    ),
    pool.query(
      `SELECT e.booking_id, e.order_gross, e.operational_cost, e.net_amount, b.event_date
       FROM earnings e
       JOIN bookings b ON b.id = e.booking_id
       WHERE e.owner_id = $1
       ORDER BY b.event_date DESC
       LIMIT 20`,
      [ownerId]
    ),
  ]);

  return {
    inventory_utilization: inventory.rows,
    recent_earnings: earnings.rows,
    generated_at: new Date().toISOString(),
  };
}

/**
 * Staff dashboard: today's assigned jobs and any IDs still held from
 * completed bookings that haven't been returned to customers yet.
 */
async function getStaffDashboard(staffId) {
  const [jobs, idsHeld] = await Promise.all([
    pool.query(
      `SELECT b.id AS booking_id, c.name AS customer_name, b.delivery_address,
              b.start_time, b.end_time, b.status
       FROM booking_staff bs
       JOIN bookings b ON b.id = bs.booking_id
       JOIN customers c ON c.id = b.customer_id
       WHERE bs.staff_id = $1
         AND b.event_date = CURRENT_DATE
       ORDER BY b.start_time ASC NULLS LAST`,
      [staffId]
    ),
    pool.query(
      `SELECT b.id AS booking_id, c.name AS customer_name, b.id_held
       FROM bookings b
       JOIN customers c ON c.id = b.customer_id
       WHERE b.id_held_by = $1
         AND b.id_held IS NOT NULL
         AND b.id_returned = FALSE`,
      [staffId]
    ),
  ]);

  return {
    todays_jobs: jobs.rows,
    ids_not_yet_returned: idsHeld.rows,
    generated_at: new Date().toISOString(),
  };
}

module.exports = { getAdminDashboard, getOwnerDashboard, getStaffDashboard };