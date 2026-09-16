// Directory: services/receipt.js
//
// Renders a printable HTML quotation/receipt from a breakdown object
// produced by services/quotation.js#calculateQuotation(). Customers and
// admins open this in a new tab and use the browser's "Print -> Save as
// PDF" to get a PDF copy - no extra PDF library/dependency needed.
//
// NOTE: this file used to be an accidental duplicate of quotation.js and
// did NOT export renderReceiptHtml, even though routes/quotation.js
// (formerly quotation.example.js) already imported it. That was a real
// bug - the /quotation/receipt-html endpoint would have crashed on first
// use. Fixed here.

const { calculateQuotation } = require('./quotation');

const CURRENCY = process.env.CURRENCY_SYMBOL || '\u20B1'; // PHP peso by default, matches README defaults

function money(n) {
  return `${CURRENCY}${Number(n || 0).toFixed(2)}`;
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * @param {object} breakdown  Output of calculateQuotation()
 * @param {object} meta
 * @param {string} [meta.bookingRef]     Booking reference/ID to print on the doc
 * @param {string} [meta.customerName]
 * @param {string} [meta.eventDate]      ISO date string
 * @param {string} [meta.businessName]
 * @param {boolean} [meta.isReceipt]     true = a receipt for a paid booking, false = "Quotation" (estimate)
 * @param {number} [meta.amountPaid]     for receipts, how much has actually been paid so far
 * @param {Array}  [meta.paymentQrCodes] active rows from payment_qr_codes (Phase 2, item #7) -
 *                                       static GCash/Maya/etc QR images, NOT a live payment API.
 *                                       Each: { provider, account_name, account_number, image_url }
 * @param {string} [meta.paymentInstructions] business_settings.payment_instructions free text
 * @param {boolean} [meta.receiptsAreBirRegistered] business_settings.receipts_are_bir_registered -
 *                                       ONLY when true is this document allowed to call itself an
 *                                       "Official Receipt." Until the business has a BIR Authority-to-Print
 *                                       or CAS/POS accreditation backing this document, printing "Official
 *                                       Receipt" on it would misrepresent what it is, so it's labeled
 *                                       "Provisional Receipt" instead. See routes/settings.js for the
 *                                       admin-side switch and db/migrations/016_tax_compliance_fields.sql.
 * @param {string} [meta.tin]            business_settings.tin, printed on the doc once registered
 * @param {string} [meta.receiptAuthorityNumber] business_settings.receipt_authority_number (ATP/CAS number)
 * @param {number|string} [meta.receiptNumber] sequential receipt number for this document (BIR requires
 *                                       gap-free sequential numbering once receipts are BIR-registered)
 * @returns {string} full standalone HTML document
 */
function renderReceiptHtml(breakdown, meta = {}) {
  const {
    bookingRef = '\u2014',
    customerName = '\u2014',
    eventDate = null,
    businessName = process.env.BUSINESS_NAME || 'Tables & Chairs Rental',
    isReceipt = false,
    amountPaid = null,
    paymentQrCodes = [],
    paymentInstructions = null,
    receiptsAreBirRegistered = false,
    tin = null,
    receiptAuthorityNumber = null,
    receiptNumber = null,
  } = meta;

  const docTitle = isReceipt
    ? (receiptsAreBirRegistered ? 'Official Receipt' : 'Provisional Receipt')
    : 'Quotation';
  const complianceNote = isReceipt && !receiptsAreBirRegistered
    ? `<p class="compliance-note">This is a provisional receipt of payment, not a BIR-registered Official Receipt.
       A BIR-registered receipt/invoice will follow once the business's Authority-to-Print or
       accredited system is in place.</p>`
    : '';
  const complianceLine = isReceipt && receiptsAreBirRegistered
    ? `<dt>TIN</dt><dd>${escapeHtml(tin || '\u2014')}</dd>
       <dt>ATP/Accreditation No.</dt><dd>${escapeHtml(receiptAuthorityNumber || '\u2014')}</dd>
       ${receiptNumber != null ? `<dt>OR No.</dt><dd>${escapeHtml(String(receiptNumber))}</dd>` : ''}`
    : '';
  const generatedAt = new Date(breakdown.generated_at || Date.now()).toLocaleString('en-PH');
  const eventDateStr = eventDate
    ? new Date(eventDate).toLocaleDateString('en-PH', { year: 'numeric', month: 'long', day: 'numeric' })
    : '\u2014';

  const itemRows = (breakdown.items || [])
    .map(
      (l) => `
      <tr>
        <td>${escapeHtml(l.name)}</td>
        <td class="num">${l.quantity}</td>
        <td class="num">${l.days_rented}</td>
        <td class="num">${money(l.rate_used)}</td>
        <td class="num">${money(l.line_total)}</td>
      </tr>`
    )
    .join('');

  const addonRows = (breakdown.addons || [])
    .map(
      (l) => `
      <tr>
        <td>${escapeHtml(l.name)} <span class="tag">add-on</span></td>
        <td class="num">${l.quantity}</td>
        <td class="num">\u2014</td>
        <td class="num">${money(l.rate_used)}</td>
        <td class="num">${money(l.line_total)}</td>
      </tr>`
    )
    .join('');

  const seasonalSurchargeLabel = breakdown.seasonal_surcharge_type === 'flat'
    ? `Seasonal/peak pricing surcharge${breakdown.seasonal_surcharge_rule_name ? ` (${escapeHtml(breakdown.seasonal_surcharge_rule_name)})` : ''}`
    : `Seasonal/peak pricing surcharge (${breakdown.seasonal_surcharge_percent}% on rental items${breakdown.seasonal_surcharge_rule_name ? `, ${escapeHtml(breakdown.seasonal_surcharge_rule_name)}` : ''})`;
  const seasonalSurchargeRow = breakdown.seasonal_surcharge_amount
    ? `
      <tr class="discount">
        <td colspan="4">${seasonalSurchargeLabel}</td>
        <td class="num">${money(breakdown.seasonal_surcharge_amount)}</td>
      </tr>`
    : '';

  const deliveryRow = breakdown.delivery
    ? `
      <tr>
        <td>Delivery (${escapeHtml(breakdown.delivery.zone_name || 'zone')}, ${breakdown.delivery.km || 0} km)</td>
        <td class="num">1</td>
        <td class="num">\u2014</td>
        <td class="num">${money(breakdown.delivery.fee)}</td>
        <td class="num">${money(breakdown.delivery.fee)}</td>
      </tr>`
    : `
      <tr>
        <td>Pickup (self-collect)</td>
        <td class="num">\u2014</td>
        <td class="num">\u2014</td>
        <td class="num">Free</td>
        <td class="num">${money(0)}</td>
      </tr>`;

  const voucherRow = breakdown.voucher
    ? `
      <tr class="discount">
        <td colspan="4">Voucher applied (${escapeHtml(breakdown.voucher.code)}, ${breakdown.voucher.discount_percent}% off)</td>
        <td class="num">-${money(breakdown.voucher_discount)}</td>
      </tr>`
    : '';

  const paidRow =
    isReceipt && amountPaid !== null
      ? `
      <tr>
        <td colspan="4" class="label">Amount paid</td>
        <td class="num">${money(amountPaid)}</td>
      </tr>
      <tr>
        <td colspan="4" class="label">Balance remaining</td>
        <td class="num">${money(Math.max(0, breakdown.grand_total - amountPaid))}</td>
      </tr>`
      : `
      <tr>
        <td colspan="4" class="label">Deposit required (delivery only)</td>
        <td class="num">${money(breakdown.deposit_required)}</td>
      </tr>
      <tr>
        <td colspan="4" class="label">Balance due</td>
        <td class="num">${money(breakdown.balance_due)}</td>
      </tr>`;

  const damageDepositRow =
    breakdown.damage_deposit > 0
      ? `
      <tr>
        <td colspan="4" class="label">Refundable damage deposit</td>
        <td class="num">${money(breakdown.damage_deposit)}</td>
      </tr>`
      : '';

  // Payment QR block (Phase 2, item #7) - static GCash/Maya/etc images
  // only, no PayMongo/API integration and no automated confirmation.
  // Shown whenever something is still owed: always on a quotation
  // (nothing has been paid yet), and on a receipt only if a balance
  // remains (e.g. a delivery deposit was paid but the full total wasn't).
  const outstandingAmount = isReceipt
    ? Math.max(0, Number(breakdown.grand_total || 0) - Number(amountPaid || 0))
    : Number(breakdown.grand_total || 0);
  const showPaymentQr = outstandingAmount > 0.005 && paymentQrCodes.length > 0;

  const paymentQrBlock = showPaymentQr
    ? `
  <div class="panel-qr">
    <h2 style="font-size:15px; margin:0 0 8px;">How to pay</h2>
    ${paymentInstructions ? `<p style="font-size:13px; color:#374151; margin:0 0 12px;">${escapeHtml(paymentInstructions)}</p>` : ''}
    <div class="qr-row">
      ${paymentQrCodes
        .map(
          (q) => `
        <div class="qr-card">
          <img src="${escapeHtml(q.image_url)}" alt="${escapeHtml(q.provider)} QR code" />
          <div class="qr-provider">${escapeHtml(q.provider)}</div>
          ${q.account_name ? `<div class="qr-detail">${escapeHtml(q.account_name)}</div>` : ''}
          ${q.account_number ? `<div class="qr-detail">${escapeHtml(q.account_number)}</div>` : ''}
        </div>`
        )
        .join('')}
    </div>
    <p style="font-size:11.5px; color:#6b7280; margin:10px 0 0;">
      After paying, keep your reference number and let us know so we can confirm it against your booking -
      payments are checked and confirmed by hand, not automatically.
    </p>
  </div>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<title>${docTitle} ${escapeHtml(bookingRef)} - ${escapeHtml(businessName)}</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #1f2933; max-width: 720px; margin: 32px auto; padding: 0 16px; }
  .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #2b2118; padding-bottom: 12px; margin-bottom: 20px; }
  .header h1 { margin: 0; font-size: 22px; }
  .header .doc-type { font-size: 14px; text-transform: uppercase; letter-spacing: 1px; color: #6b7280; margin-top: 4px; }
  .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; margin-bottom: 20px; font-size: 14px; }
  .meta-grid dt { color: #6b7280; }
  .meta-grid dd { margin: 0; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; margin-bottom: 8px; }
  th { text-align: left; border-bottom: 2px solid #2b2118; padding: 8px 6px; font-size: 12px; text-transform: uppercase; color: #6b7280; }
  td { padding: 8px 6px; border-bottom: 1px solid #e5e7eb; }
  td.num, th.num { text-align: right; }
  tr.discount td { color: #b91c1c; }
  tr td.label { text-align: right; font-weight: 600; border-bottom: none; padding-top: 12px; }
  tr:last-child td.num { font-size: 16px; }
  .grand-total td { font-size: 18px; font-weight: 700; border-top: 2px solid #2b2118; padding-top: 12px; }
  .tag { font-size: 10px; background: #f3f4f6; border-radius: 4px; padding: 1px 6px; margin-left: 4px; color: #6b7280; }
  .footer { margin-top: 28px; font-size: 12px; color: #6b7280; border-top: 1px solid #e5e7eb; padding-top: 12px; }
  .compliance-note { font-size: 12px; color: #92400e; background: #fffbeb; border: 1px solid #fde68a; border-radius: 6px; padding: 8px 12px; margin: 12px 0; }
  .print-btn { margin: 16px 0; padding: 8px 16px; background: #2b2118; color: #fff; border: none; border-radius: 6px; cursor: pointer; font-size: 14px; }
  .panel-qr { margin-top: 20px; padding: 14px 16px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fafafa; }
  .qr-row { display: flex; flex-wrap: wrap; gap: 18px; }
  .qr-card { text-align: center; width: 150px; }
  .qr-card img { width: 140px; height: 140px; object-fit: contain; border: 1px solid #e5e7eb; border-radius: 6px; background: #fff; }
  .qr-provider { font-weight: 700; font-size: 13px; margin-top: 6px; }
  .qr-detail { font-size: 12px; color: #4b5563; }
  @media print { .print-btn { display: none; } body { margin: 0; } }
</style>
</head>
<body>
  <button class="print-btn" id="printBtn">Print / Save as PDF</button>
  <div class="header">
    <div>
      <h1>${escapeHtml(businessName)}</h1>
      <div class="doc-type">${docTitle}${isReceipt ? '' : ' (estimate - not a confirmed booking until accepted)'}</div>
    </div>
    <div style="text-align:right; font-size:13px; color:#6b7280;">
      Ref: <strong>${escapeHtml(bookingRef)}</strong><br/>
      Generated: ${generatedAt}
    </div>
  </div>

  ${complianceNote}

  <dl class="meta-grid">
    <dt>Customer</dt><dd>${escapeHtml(customerName)}</dd>
    <dt>Event date</dt><dd>${eventDateStr}</dd>
    <dt>Fulfillment</dt><dd>${breakdown.fulfillment_method === 'delivery' ? 'Delivery' : 'Pickup'}</dd>
    <dt>Status</dt><dd>${isReceipt ? 'Paid / Confirmed' : 'Pending acceptance'}</dd>
    ${complianceLine}
  </dl>

  <table>
    <thead>
      <tr>
        <th>Item</th>
        <th class="num">Qty</th>
        <th class="num">Days</th>
        <th class="num">Rate</th>
        <th class="num">Amount</th>
      </tr>
    </thead>
    <tbody>
      ${itemRows}
      ${seasonalSurchargeRow}
      ${addonRows}
      ${deliveryRow}
      ${voucherRow}
    </tbody>
  </table>

  <table>
    <tbody>
      <tr class="grand-total">
        <td colspan="4" class="label">Grand total</td>
        <td class="num">${money(breakdown.grand_total)}</td>
      </tr>
      ${paidRow}
      ${damageDepositRow}
    </tbody>
  </table>
  ${paymentQrBlock}

  <div class="footer">
    This ${isReceipt ? 'receipt confirms payment received against' : 'quotation is an estimate for'} the items and
    dates listed above. Prices are subject to the Terms &amp; Conditions accepted at booking time. Damage deposits
    (if any) are refunded after items are inspected on return. Thank you for renting with us!
  </div>
</body>
</html>`;
}

module.exports = { calculateQuotation, renderReceiptHtml };
