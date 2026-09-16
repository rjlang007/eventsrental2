const crypto = require('crypto');

// Algorithm 5E - runs on booking status -> 'completed'.
// Tier discounts approximate the spec's examples (3rd = 5% off, 5th = free
// delivery, 10th = VIP). Free delivery is modeled as a 100%-off-delivery flag
// via discount_percent on a voucher scoped by admin logic when applied; here
// we record it as a distinctly labeled voucher so admin can honor it manually
// until delivery-fee-specific redemption logic is built.
const REWARD_TIERS = {
  3: { discount_percent: 5, label: '5% off next booking' },
  5: { discount_percent: 100, label: 'Free delivery on next booking' },
  10: { discount_percent: 15, label: 'VIP - 15% off next booking' },
};

function generateVoucherCode() {
  return 'RENT-' + crypto.randomBytes(4).toString('hex').toUpperCase();
}

async function runLoyaltyTrigger(client, customerId) {
  const customerResult = await client.query(
    `UPDATE customers SET loyalty_count = loyalty_count + 1 WHERE id = $1 RETURNING *`,
    [customerId]
  );
  const customer = customerResult.rows[0];
  if (!customer) return null;

  const tier = REWARD_TIERS[customer.loyalty_count];
  if (!tier) return { customer, voucher: null };

  const code = generateVoucherCode();
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 90); // vouchers valid 90 days

  const voucherResult = await client.query(
    `INSERT INTO vouchers (customer_id, code, discount_percent, expires_at)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [customerId, code, tier.discount_percent, expiresAt.toISOString().slice(0, 10)]
  );
  const voucher = voucherResult.rows[0];

  await client.query(
    `INSERT INTO notifications (user_id, type, message)
     SELECT id, 'reward_earned', $2 FROM users WHERE linked_customer_id = $1`,
    [customerId, `You've unlocked a reward at booking #${customer.loyalty_count}: ${tier.label}. Code: ${code}`]
  );

  return { customer, voucher };
}

module.exports = { runLoyaltyTrigger, generateVoucherCode };
