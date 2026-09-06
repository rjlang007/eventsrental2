// Algorithm 5D v2 (Section 5) — runs when a booking's status transitions to 'completed'.
//
// SPLIT MODEL — investment-percentage based, not per-batch/per-owner-stock based:
//   1. order_gross = the booking's item subtotal (ALL items, regardless of
//      whose purchase batch fulfilled them — stock ownership no longer
//      determines who gets credited).
//   2. operational_cost = delivery_fee + labor_fee + any expenses logged
//      against this booking (fuel, vehicle maintenance, travel/fare, etc. —
//      see routes/settings.js POST /expenses with related_booking_id set).
//   3. adjusted_gross = order_gross - operational_cost. This is the shared
//      profit pool for the booking.
//   4. Randall (the owner flagged runs_business = true) takes a flat
//      management_fee_percent off the top of adjusted_gross, for running
//      day-to-day operations.
//   5. distributable_amount = adjusted_gross - management_fee_amount.
//   6. distributable_amount is split among all ACTIVE owners (including
//      Randall — see owners.is_active) in proportion to owners.investment_percent
//      — i.e. by how much capital each person put into the business, not by
//      whose item was rented. Randall's net_amount = his management_fee_amount
//      + his own investment_share_amount. A newly-added owner or one removed
//      via is_active changes this split starting with the next booking that
//      completes — nothing needs to be recalculated by hand.
//   7. If the booking has a late_fee_amount or cleaning_fee_amount, that
//      money is Randall's personal income (his own time/cost to handle late
//      returns and cleaning) and is NOT part of the shared pool — it's
//      written as a separate 'personal_fee_income' row, credited 100% to
//      Randall only.
//
// Every row's rates (management_fee_percent, investment_percent_used) are
// frozen at the moment they're written, and every row gets a plain-English
// `explanation` string — so if the admin changes an owner's investment % or
// the management fee % later, every past transaction still reads exactly as
// it was actually calculated, and only new bookings use the new numbers.
async function runEarningsSplit(client, bookingId) {
  const bookingResult = await client.query(
    'SELECT * FROM bookings WHERE id = $1',
    [bookingId]
  );
  const booking = bookingResult.rows[0];
  if (!booking) throw new Error(`Booking ${bookingId} not found`);

  const itemsResult = await client.query(
    `SELECT bi.* FROM booking_items bi WHERE bi.booking_id = $1`,
    [bookingId]
  );
  const items = itemsResult.rows;

  const addonsResult = await client.query(
    `SELECT ba.* FROM booking_addons ba WHERE ba.booking_id = $1`,
    [bookingId]
  );
  const bookedAddons = addonsResult.rows;

  if (items.length === 0 && bookedAddons.length === 0) return [];

  const peso = (n) => `₱${Number(n).toFixed(2)}`;
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  const orderGross = round2(
    items.reduce((sum, i) => sum + Number(i.rate_used) * i.quantity * i.days_rented, 0) +
    bookedAddons.reduce((sum, a) => sum + Number(a.rate_used) * a.quantity, 0)
  );

  // Operational costs = booking-level delivery/labor fee, PLUS any logged
  // expenses tied to this specific booking (fuel, vehicle maintenance,
  // travel/fare, etc. via expenses.related_booking_id) — so those costs
  // actually reduce the shared pool instead of silently eating into
  // Randall's own pocket.
  const bookingExpensesResult = await client.query(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE related_booking_id = $1`,
    [bookingId]
  );
  const loggedExpenses = Number(bookingExpensesResult.rows[0].total);
  const operationalCost = round2(
    Number(booking.delivery_fee || 0) + Number(booking.labor_fee || 0) + loggedExpenses
  );

  const adjustedGross = round2(orderGross - operationalCost);

  // Only owners currently flagged is_active participate in this (and every
  // future) split — this is what makes the split "responsive" to owners
  // being added or removed. Because this query runs fresh every time a
  // booking completes (not once at startup), a co-owner added or
  // deactivated in the admin console takes effect on the very next booking
  // that completes, with no code change or restart needed. Past earnings
  // rows for a since-removed owner are untouched (see the comment on
  // owners.is_active in db/schema.sql).
  const ownersResult = await client.query('SELECT * FROM owners WHERE is_active = true ORDER BY id');
  const owners = ownersResult.rows;

  // Randall = whoever is flagged runs_business. If nobody is flagged
  // (misconfigured / migration not run), skip the management-fee step
  // rather than guessing who should get it — the investment split still runs.
  const primaryOwner = owners.find((o) => o.runs_business === true);

  const settingsResult = await client.query(
    'SELECT management_fee_percent FROM business_settings WHERE id = 1'
  );
  const managementFeePercent =
    settingsResult.rows[0] && settingsResult.rows[0].management_fee_percent != null
      ? Number(settingsResult.rows[0].management_fee_percent)
      : 20;

  const managementFeeAmount = primaryOwner
    ? round2(adjustedGross * (managementFeePercent / 100))
    : 0;
  const distributableAmount = round2(adjustedGross - managementFeeAmount);

  // Guard against a misconfigured admin console leaving investment_percent
  // values that don't sum to 100 (e.g. a new owner added but not yet
  // assigned a %). We still split proportionally against whatever the
  // percentages actually sum to, rather than silently losing/inventing
  // money — but this getting triggered is a sign the admin should fix the
  // owners' investment_percent values.
  const totalInvestmentPercent = owners.reduce(
    (sum, o) => sum + Number(o.investment_percent || 0), 0
  );

  const inserted = [];

  for (const owner of owners) {
    const investmentPercentUsed = Number(owner.investment_percent || 0);
    const shareRatio = totalInvestmentPercent > 0 ? investmentPercentUsed / totalInvestmentPercent : 0;
    const investmentShareAmount = round2(distributableAmount * shareRatio);

    const isPrimaryOwner = owner.runs_business === true;
    const ownerManagementFee = isPrimaryOwner ? managementFeeAmount : 0;
    const netAmount = round2(ownerManagementFee + investmentShareAmount);

    // Owners with 0% investment and no management-fee role have nothing to
    // record for this booking — skip writing an empty row for them.
    if (netAmount === 0 && investmentPercentUsed === 0 && !isPrimaryOwner) continue;

    let explanation =
      `Booking revenue ${peso(orderGross)}, minus ${peso(operationalCost)} operational costs ` +
      `(delivery/labor/fuel/maintenance/travel) = ${peso(adjustedGross)} shared profit pool.`;
    if (isPrimaryOwner) {
      explanation += ` Minus ${managementFeePercent}% management fee to ${owner.name} for running the business ` +
        `(${peso(managementFeeAmount)}) = ${peso(distributableAmount)} left to split by investment %.`;
    } else if (primaryOwner) {
      explanation += ` ${peso(distributableAmount)} left to split by investment % after ${primaryOwner.name}'s ` +
        `${managementFeePercent}% management fee.`;
    } else {
      explanation += ` ${peso(distributableAmount)} left to split by investment % (no management fee applied).`;
    }
    explanation += ` ${owner.name}'s investment share: ${investmentPercentUsed}% of ${peso(distributableAmount)} = ${peso(investmentShareAmount)}.`;
    explanation += isPrimaryOwner
      ? ` Net total (management fee + investment share): ${peso(netAmount)}.`
      : ` Net: ${peso(netAmount)}.`;

    const result = await client.query(
      `INSERT INTO earnings
         (booking_id, owner_id, order_gross, operational_cost, adjusted_gross,
          management_fee_percent, management_fee_amount, distributable_amount,
          investment_percent_used, investment_share_amount, net_amount,
          payout_status, entry_type, explanation)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'pending', 'investment_share', $12)
       RETURNING *`,
      [
        bookingId,
        owner.id,
        orderGross,
        operationalCost,
        adjustedGross,
        managementFeePercent,
        ownerManagementFee,
        distributableAmount,
        investmentPercentUsed,
        investmentShareAmount,
        netAmount,
        explanation,
      ]
    );
    inserted.push(result.rows[0]);
  }

  // Late/cleaning fees are Randall's personal income — never split with
  // co-owners. Written as a distinct, clearly-labeled row so it's still
  // fully auditable, just outside the shared pool.
  const personalFeeTotal = round2(
    Number(booking.late_fee_amount || 0) + Number(booking.cleaning_fee_amount || 0)
  );
  if (personalFeeTotal > 0 && primaryOwner) {
    const feeParts = [];
    if (Number(booking.late_fee_amount || 0) > 0) feeParts.push(`late fee ${peso(booking.late_fee_amount)}`);
    if (Number(booking.cleaning_fee_amount || 0) > 0) feeParts.push(`cleaning fee ${peso(booking.cleaning_fee_amount)}`);
    const feeExplanation =
      `${feeParts.join(' + ')} on booking #${bookingId}, kept entirely by ${primaryOwner.name} as personal ` +
      `income (not split with co-owners): ${peso(personalFeeTotal)}.`;

    const feeResult = await client.query(
      `INSERT INTO earnings
         (booking_id, owner_id, order_gross, operational_cost, adjusted_gross,
          management_fee_percent, management_fee_amount, distributable_amount,
          investment_percent_used, investment_share_amount, net_amount,
          payout_status, entry_type, explanation)
       VALUES ($1, $2, NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, $3, 'pending', 'personal_fee_income', $4)
       RETURNING *`,
      [bookingId, primaryOwner.id, personalFeeTotal, feeExplanation]
    );
    inserted.push(feeResult.rows[0]);
  }

  return inserted;
}

module.exports = { runEarningsSplit };
