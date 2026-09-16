const { runEarningsSplit } = require('../../services/earnings');

// ---------------------------------------------------------------------------
// Mock Postgres client
//
// runEarningsSplit() only ever touches its `client` argument through
// `client.query(sql, params)`, in a fixed, known sequence:
//   1. SELECT * FROM bookings WHERE id = $1
//   2. SELECT bi.* FROM booking_items bi WHERE bi.booking_id = $1
//   3. SELECT ba.* FROM booking_addons ba WHERE ba.booking_id = $1
//   4. SELECT COALESCE(SUM(amount), 0) AS total FROM expenses WHERE related_booking_id = $1
//   5. SELECT * FROM owners WHERE is_active = true ORDER BY id
//   6. SELECT management_fee_percent FROM business_settings WHERE id = 1
//   7. one INSERT INTO earnings (... 'investment_share' ...) per owner with a nonzero row
//   8. one INSERT INTO earnings (... 'personal_fee_income' ...) if late/cleaning fees exist
//
// That fixed shape means we can test the real money-math in earnings.js
// without a live database: the mock below pattern-matches on the SQL text
// (which is the actual contract earnings.js relies on) and, for the INSERT
// calls, echoes back a row built from exactly the params earnings.js sent -
// the same thing a real `RETURNING *` would hand back.
// ---------------------------------------------------------------------------
function makeMockClient({ booking, items, addons, owners, managementFeePercent, bookingExpensesTotal = 0 }) {
  const insertedRows = [];

  const query = jest.fn(async (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();

    if (s.startsWith('SELECT * FROM bookings WHERE id')) {
      return { rows: booking ? [booking] : [] };
    }
    if (s.startsWith('SELECT bi.* FROM booking_items')) {
      return { rows: items || [] };
    }
    if (s.startsWith('SELECT ba.* FROM booking_addons')) {
      return { rows: addons || [] };
    }
    if (s.startsWith('SELECT COALESCE(SUM(amount), 0) AS total FROM expenses')) {
      return { rows: [{ total: bookingExpensesTotal }] };
    }
    if (s.startsWith('SELECT * FROM owners WHERE is_active = true ORDER BY id')) {
      return { rows: owners || [] };
    }
    if (s.startsWith('SELECT management_fee_percent FROM business_settings')) {
      return { rows: managementFeePercent === undefined ? [] : [{ management_fee_percent: managementFeePercent }] };
    }
    if (s.startsWith('INSERT INTO earnings') && s.includes("'investment_share'")) {
      const [
        bookingId, ownerId, orderGross, operationalCost, adjustedGross,
        managementFeePct, managementFeeAmount, distributableAmount,
        investmentPercentUsed, investmentShareAmount, netAmount, explanation,
      ] = params;
      const row = {
        booking_id: bookingId,
        owner_id: ownerId,
        order_gross: orderGross,
        operational_cost: operationalCost,
        adjusted_gross: adjustedGross,
        management_fee_percent: managementFeePct,
        management_fee_amount: managementFeeAmount,
        distributable_amount: distributableAmount,
        investment_percent_used: investmentPercentUsed,
        investment_share_amount: investmentShareAmount,
        net_amount: netAmount,
        payout_status: 'pending',
        entry_type: 'investment_share',
        explanation,
      };
      insertedRows.push(row);
      return { rows: [row] };
    }
    if (s.startsWith('INSERT INTO earnings') && s.includes("'personal_fee_income'")) {
      const [bookingId, ownerId, netAmount, explanation] = params;
      const row = {
        booking_id: bookingId,
        owner_id: ownerId,
        order_gross: null,
        operational_cost: null,
        adjusted_gross: null,
        management_fee_percent: null,
        management_fee_amount: 0,
        distributable_amount: null,
        investment_percent_used: null,
        investment_share_amount: 0,
        net_amount: netAmount,
        payout_status: 'pending',
        entry_type: 'personal_fee_income',
        explanation,
      };
      insertedRows.push(row);
      return { rows: [row] };
    }

    throw new Error(`earnings.test.js mock received an unexpected query: ${s}`);
  });

  return { query, insertedRows };
}

// A value that's already been rounded to whole centavos has no more than
// 2 decimal places of real precision - this catches floating-point noise
// like 19.200000000000003 slipping into a row that's meant to be handed
// to an accountant.
function expectRoundedToCents(value) {
  expect(Math.abs(value * 100 - Math.round(value * 100))).toBeLessThan(1e-6);
}

describe('runEarningsSplit', () => {
  test('booking not found throws', async () => {
    const client = makeMockClient({ booking: null, items: [], owners: [] });
    await expect(runEarningsSplit(client, 999)).rejects.toThrow('Booking 999 not found');
  });

  test('a booking with no line items returns an empty array and writes nothing', async () => {
    const client = makeMockClient({
      booking: { id: 1, delivery_fee: 0, labor_fee: 0 },
      items: [],
      owners: [],
    });
    const result = await runEarningsSplit(client, 1);
    expect(result).toEqual([]);
    expect(client.insertedRows).toHaveLength(0);
  });

  test('single owner at 100% investment, no management fee configured: net is the full adjusted gross', async () => {
    const client = makeMockClient({
      booking: { id: 1, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [{ id: 1, name: 'Wife', investment_percent: 100, runs_business: false }],
      managementFeePercent: 20, // no owner flagged runs_business -> fee step skipped entirely
    });

    const result = await runEarningsSplit(client, 1);

    expect(result).toHaveLength(1);
    const row = result[0];
    expect(row.entry_type).toBe('investment_share');
    expect(row.order_gross).toBe(1000);
    expect(row.operational_cost).toBe(0);
    expect(row.adjusted_gross).toBe(1000);
    expect(row.management_fee_amount).toBe(0); // no primary owner configured -> no fee taken
    expect(row.investment_share_amount).toBe(1000); // 100% of the full pool
    expect(row.net_amount).toBe(1000);
  });

  test('operational costs (delivery/labor + logged expenses) reduce the shared pool before any split', async () => {
    const client = makeMockClient({
      booking: { id: 42, delivery_fee: 150, labor_fee: 50 }, // + 100 logged expenses = 300 total
      items: [{ rate_used: 700, quantity: 1, days_rented: 1 }, { rate_used: 300, quantity: 1, days_rented: 1 }],
      owners: [{ id: 1, name: 'Wife', investment_percent: 100, runs_business: false }],
      managementFeePercent: 20,
      bookingExpensesTotal: 100,
    });

    const result = await runEarningsSplit(client, 42);
    expect(result).toHaveLength(1);

    expect(result[0].order_gross).toBe(1000);
    expect(result[0].operational_cost).toBe(300); // 150 + 50 + 100
    expect(result[0].adjusted_gross).toBe(700); // 1000 - 300
    expect(result[0].investment_share_amount).toBe(700); // 100% of the pool, no management fee configured
  });

  test('management fee: the runs_business owner takes their % off the top before the investment split', async () => {
    const client = makeMockClient({
      booking: { id: 7, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [
        { id: 1, name: 'Randall', investment_percent: 50, runs_business: true },
        { id: 2, name: 'Wife', investment_percent: 50, runs_business: false },
      ],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 7);
    expect(result).toHaveLength(2);

    const randallRow = result.find((r) => r.owner_id === 1);
    const wifeRow = result.find((r) => r.owner_id === 2);

    // Management fee: 20% of the 1000 pool = 200. Distributable = 800,
    // split 50/50 by investment %: 400 each.
    expect(randallRow.management_fee_amount).toBe(200);
    expect(randallRow.distributable_amount).toBe(800);
    expect(randallRow.investment_share_amount).toBe(400);
    expect(randallRow.net_amount).toBe(600); // 200 management fee + 400 investment share

    expect(wifeRow.management_fee_amount).toBe(0);
    expect(wifeRow.investment_share_amount).toBe(400);
    expect(wifeRow.net_amount).toBe(400);

    // The management fee plus both investment shares must sum back to the
    // original adjusted gross - nobody's money should vanish or double up.
    expect(randallRow.management_fee_amount + randallRow.investment_share_amount + wifeRow.investment_share_amount).toBe(1000);
  });

  test('investment split is proportional even with an uneven 3-way split', async () => {
    const client = makeMockClient({
      booking: { id: 8, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [
        { id: 1, name: 'Randall', investment_percent: 40, runs_business: true },
        { id: 2, name: 'Mother', investment_percent: 35, runs_business: false },
        { id: 3, name: 'Wife', investment_percent: 25, runs_business: false },
      ],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 8);
    expect(result).toHaveLength(3);

    // Management fee = 200, distributable = 800.
    const randallRow = result.find((r) => r.owner_id === 1);
    const motherRow = result.find((r) => r.owner_id === 2);
    const wifeRow = result.find((r) => r.owner_id === 3);

    expect(randallRow.investment_share_amount).toBe(320); // 40% of 800
    expect(motherRow.investment_share_amount).toBe(280); // 35% of 800
    expect(wifeRow.investment_share_amount).toBe(200); // 25% of 800

    expect(randallRow.net_amount).toBe(520); // 200 management fee + 320
  });

  test('no owner is flagged runs_business: management fee step is skipped entirely, not guessed', async () => {
    const client = makeMockClient({
      booking: { id: 10, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [{ id: 2, name: 'Wife', investment_percent: 100, runs_business: false }],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 10);

    expect(result).toHaveLength(1);
    expect(result[0].management_fee_amount).toBe(0);
    expect(result[0].net_amount).toBe(1000);
  });

  test('missing business_settings row falls back to the documented 20% default management fee', async () => {
    const client = makeMockClient({
      booking: { id: 11, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [{ id: 1, name: 'Randall', investment_percent: 100, runs_business: true }],
      managementFeePercent: undefined, // simulates no row in business_settings
    });

    const result = await runEarningsSplit(client, 11);
    expect(result[0].management_fee_amount).toBe(200); // default 20% of 1000
  });

  test('owners whose investment_percent do not sum to 100 still split proportionally against the actual total', async () => {
    // Sums to 60, not 100 - e.g. a new owner added but not yet assigned a %.
    // The split should still be proportional (2:1) against the actual 60,
    // not silently invent or lose money.
    const client = makeMockClient({
      booking: { id: 20, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 900, quantity: 1, days_rented: 1 }],
      owners: [
        { id: 1, name: 'Randall', investment_percent: 40, runs_business: false },
        { id: 2, name: 'Mother', investment_percent: 20, runs_business: false },
      ],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 20);
    const randallRow = result.find((r) => r.owner_id === 1);
    const motherRow = result.find((r) => r.owner_id === 2);

    // No runs_business owner -> full 900 is distributable, split 40:20 (2:1).
    expect(randallRow.investment_share_amount).toBe(600);
    expect(motherRow.investment_share_amount).toBe(300);
  });

  test('late and cleaning fees are written as a separate personal_fee_income row credited entirely to the runs_business owner', async () => {
    const client = makeMockClient({
      booking: { id: 30, delivery_fee: 0, labor_fee: 0, late_fee_amount: 100, cleaning_fee_amount: 50 },
      items: [{ rate_used: 1000, quantity: 1, days_rented: 1 }],
      owners: [
        { id: 1, name: 'Randall', investment_percent: 50, runs_business: true },
        { id: 2, name: 'Wife', investment_percent: 50, runs_business: false },
      ],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 30);
    // 2 investment_share rows + 1 personal_fee_income row
    expect(result).toHaveLength(3);

    const feeRow = result.find((r) => r.entry_type === 'personal_fee_income');
    expect(feeRow.owner_id).toBe(1);
    expect(feeRow.net_amount).toBe(150); // 100 + 50

    const wifeRow = result.find((r) => r.owner_id === 2 && r.entry_type === 'investment_share');
    // Wife's investment share is untouched by the late/cleaning fees -
    // those never enter the shared pool.
    expect(wifeRow.net_amount).toBe(400); // 50% of (1000 - 200 management fee)
  });

  test('add-on revenue (tablecloths, skirting, etc.) counts toward order_gross alongside item rentals', async () => {
    const client = makeMockClient({
      booking: { id: 50, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 800, quantity: 1, days_rented: 1 }],
      addons: [{ rate_used: 30, quantity: 4 }], // 4 tablecloths at ₱30 each = 120
      owners: [{ id: 1, name: 'Randall', investment_percent: 100, runs_business: false }],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 50);
    expect(result).toHaveLength(1);
    expect(result[0].order_gross).toBe(920); // 800 + 120
  });

  test('a booking with only add-ons and no rented items still runs the split', async () => {
    const client = makeMockClient({
      booking: { id: 51, delivery_fee: 0, labor_fee: 0 },
      items: [],
      addons: [{ rate_used: 80, quantity: 2 }], // 2 table skirting at ₱80 = 160
      owners: [{ id: 1, name: 'Randall', investment_percent: 100, runs_business: false }],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 51);
    expect(result).toHaveLength(1);
    expect(result[0].order_gross).toBe(160);
  });

  test('all monetary fields stay rounded to whole centavos even with inputs prone to floating-point drift', async () => {
    // 0.1 * 3 in raw JS floating point is 0.30000000000000004 - a classic
    // float-drift trigger. This checks the fields earnings.js explicitly
    // rounds never carry that noise into a row meant for an accountant.
    const client = makeMockClient({
      booking: { id: 12, delivery_fee: 0.1, labor_fee: 0.2 },
      items: [
        { rate_used: 0.1, quantity: 3, days_rented: 1 },
        { rate_used: 33.33, quantity: 3, days_rented: 1 },
      ],
      owners: [
        { id: 1, name: 'Randall', investment_percent: 47, runs_business: true },
        { id: 2, name: 'Mother', investment_percent: 53, runs_business: false },
      ],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 12);
    expect(result).toHaveLength(2);
    for (const row of result) {
      expectRoundedToCents(row.operational_cost);
      expectRoundedToCents(row.adjusted_gross);
      expectRoundedToCents(row.management_fee_amount);
      expectRoundedToCents(row.investment_share_amount);
      expectRoundedToCents(row.net_amount);
    }
  });

  test('each earnings row carries a plain-English explanation string (frozen at write time)', async () => {
    const client = makeMockClient({
      booking: { id: 13, delivery_fee: 0, labor_fee: 0 },
      items: [{ rate_used: 100, quantity: 1, days_rented: 1 }],
      owners: [{ id: 1, name: 'Randall', investment_percent: 100, runs_business: true }],
      managementFeePercent: 20,
    });

    const result = await runEarningsSplit(client, 13);
    expect(typeof result[0].explanation).toBe('string');
    expect(result[0].explanation).toContain('Booking revenue');
    expect(result[0].explanation).toContain('investment share');
  });
});
