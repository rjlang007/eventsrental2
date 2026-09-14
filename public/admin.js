// ============================================================
// Admin Console - Section M "Admin" sitemap, wired against the existing
// API. Vanilla JS, no build step, matches the pattern already used in
// public/app.js. Distinct localStorage keys so an admin session never
// collides with a customer session open in another tab.
// ============================================================

const state = {
  accessToken: localStorage.getItem('admin_accessToken') || null,
  refreshToken: localStorage.getItem('admin_refreshToken') || null,
  user: JSON.parse(localStorage.getItem('admin_user') || 'null'),
  view: 'dashboard',
  cache: { owners: null, staff: null, itemTypes: null, bookings: null },
  socket: null,
};
let twoFactorChallengeToken = null;
let refreshPromise = null;
let authFailureHandled = false;

function authHeaders() {
  return state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {};
}

// The access token expires after 15 minutes (Section 6 hardening). Rather
// than forcing a fresh login every time it expires, silently exchange the
// longer-lived refresh token for a new access token and retry the request
// once. Only if that also fails (refresh token itself expired/invalid, or
// revoked by logout) do we actually drop the session and show the login
// screen again.
async function tryRefreshAccessToken() {
  if (!state.refreshToken) return false;
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const res = await fetch('/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: state.refreshToken }),
      });
      if (!res.ok) return false;
      const data = await res.json();
      state.accessToken = data.accessToken;
      localStorage.setItem('admin_accessToken', data.accessToken);
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

// Fetches a printable HTML quotation/receipt from POST /quotation/receipt-html
// and opens it in a new tab (Print -> Save as PDF gives a PDF copy). Used
// by the booking drawer's "Print quotation" / "Print receipt" button.
async function openQuotationDocument(payload) {
  try {
    const res = await fetch('/quotation/receipt-html', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      toast(err.error || 'Could not generate the document.', 'error');
      return;
    }
    const html = await res.text();
    const blob = new Blob([html], { type: 'text/html' });
    const win = window.open(URL.createObjectURL(blob), '_blank');
    // Same CSP issue as the customer-facing version of this function in
    // public/app.js - see the comment there. Wiring the click handler from
    // this opener script (rather than from inside the blob document) is
    // what actually makes the button work.
    if (win) {
      win.addEventListener('load', () => {
        win.document.getElementById('printBtn')?.addEventListener('click', () => win.print());
      });
    }
  } catch {
    toast('Could not generate the document.', 'error');
  }
}

// Builds a quotation-breakdown object (same shape calculateQuotation()
// returns) directly from an already-saved booking's own stored numbers,
// instead of recalculating against current rates - a receipt for a past
// booking should show what was actually charged.
function breakdownFromBooking(b) {
  const items = (b.items || []).map((i) => ({
    item_type_id: i.item_type_id,
    name: i.item_type_name,
    quantity: i.quantity,
    days_rented: i.days_rented || 1,
    rate_used: Number(i.rate_used),
    line_total: Number(i.rate_used) * i.quantity * (i.days_rented || 1),
  }));
  const addons = (b.addons || []).map((a) => ({
    addon_id: a.addon_id,
    name: a.addon_name,
    quantity: a.quantity,
    rate_used: Number(a.rate_used),
    line_total: Number(a.rate_used) * a.quantity,
  }));
  const itemSubtotal = items.reduce((s, l) => s + l.line_total, 0);
  const addonSubtotal = addons.reduce((s, l) => s + l.line_total, 0);
  const deliveryFee = Number(b.delivery_fee || 0);

  return {
    items,
    addons,
    item_subtotal: itemSubtotal,
    seasonal_surcharge_percent: Number(b.seasonal_surcharge_percent || 0),
    seasonal_surcharge_amount: Number(b.seasonal_surcharge_amount || 0),
    addon_subtotal: addonSubtotal,
    fulfillment_method: b.fulfillment_method,
    delivery: b.fulfillment_method === 'delivery' ? { zone_name: null, km: null, fee: deliveryFee } : null,
    voucher: null,
    voucher_discount: 0,
    damage_deposit: Number(b.damage_deposit || 0),
    grand_total: Number(b.total_due || 0),
    deposit_required: Number(b.deposit_paid || 0),
    balance_due: Math.max(0, Number(b.total_due || 0) - Number(b.deposit_paid || 0)),
    generated_at: new Date().toISOString(),
  };
}

async function api(path, opts = {}) {
  const doFetch = () => fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });

  let res = await doFetch();

  if (res.status === 401 && (await tryRefreshAccessToken())) {
    res = await doFetch();
  }

  if (!res.ok) {
    if (res.status === 401) {
      if (!authFailureHandled) {
        authFailureHandled = true;
        clearSession();
        showLogin('Your session expired - please log in again.');
      }
    }
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  if (res.status === 204) return null;
  return res.json();
}

function setSession(data) {
  state.accessToken = data.accessToken;
  state.refreshToken = data.refreshToken;
  state.user = data.user;
  localStorage.setItem('admin_accessToken', data.accessToken);
  localStorage.setItem('admin_refreshToken', data.refreshToken);
  localStorage.setItem('admin_user', JSON.stringify(data.user));
  authFailureHandled = false;
}
function clearSession() {
  state.accessToken = state.refreshToken = state.user = null;
  localStorage.removeItem('admin_accessToken');
  localStorage.removeItem('admin_refreshToken');
  localStorage.removeItem('admin_user');
}

// ---------- Small helpers ----------

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}

// Renders a profile picture <img>, or a circular initials placeholder when
// no picture has been uploaded - same pattern as the customer site's
// avatarHtml() in app.js, used in the sidebar, Accounts table, and chat.
function avatarHtml(url, name, size = '') {
  const cls = `avatar${size ? ` avatar-${size}` : ''}`;
  if (url) return `<img class="${cls}" src="${esc(url)}" alt="${esc(name || 'Profile picture')}" />`;
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  return `<div class="${cls}">${esc(initial)}</div>`;
}
function money(n) {
  if (n == null) return '-';
  const num = Number(n);
  return `₱${num.toLocaleString('en-PH', { maximumFractionDigits: 2 })}`;
}
function fmtDate(d) {
  if (!d) return '-';
  return new Date(d).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
}
function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function badge(text, cls) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}
const BOOKING_STATUS_ICONS = {
  inquiry: '📝', pending_review: '⏳', confirmed: '✅',
  ongoing: '🚚', completed: '🎉', cancelled: '✕', rejected: '✕', no_show: '👻',
};
function statusBadge(status) {
  const icon = BOOKING_STATUS_ICONS[status] || '•';
  return badge(`${icon} ${status.replace('_', ' ')}`, `status-${status}`);
}
function riskBadge(flag) {
  return badge(flag, `risk-${flag}`);
}
function payoutBadge(status) {
  return badge(status, `pay-${status}`);
}

function toast(message, type = '') {
  const stack = document.getElementById('toast-stack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

// Wires a "create/save" button's click handler with a disabled+busy state
// while its async work is in flight, so a double-click or a slow connection
// can't fire the same create/save request twice (e.g. two identical
// expense entries, two staff accounts). The handler keeps its own
// try/catch for toast messaging; this just guarantees the button can't be
// re-armed until the previous attempt has actually finished.
function guardedClick(id, handler, busyLabel = 'Saving…') {
  const btn = document.getElementById(id);
  if (!btn) return;
  const idleLabel = btn.textContent;
  btn.addEventListener('click', async (e) => {
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = busyLabel;
    try {
      await handler(e);
    } finally {
      btn.disabled = false;
      btn.textContent = idleLabel;
    }
  });
}

function table(columns, rows, renderRow) {
  if (!rows.length) return `<div class="empty">Nothing here yet.</div>`;
  return `<div class="table-scroll"><table class="data">
    <thead><tr>${columns.map((c) => `<th>${c}</th>`).join('')}</tr></thead>
    <tbody>${rows.map(renderRow).join('')}</tbody>
  </table></div>`;
}

// ---------- Drawer ----------

const drawerBackdrop = document.getElementById('drawer-backdrop');
const drawerEl = document.getElementById('drawer');
function openDrawer(html) {
  drawerEl.innerHTML = `<button class="drawer-close" id="drawer-close">&times;</button>${html}`;
  drawerBackdrop.classList.remove('hidden');
  document.getElementById('drawer-close').addEventListener('click', closeDrawer);
}
function closeDrawer() {
  drawerBackdrop.classList.add('hidden');
  drawerEl.innerHTML = '';
}
drawerBackdrop.addEventListener('click', (e) => { if (e.target === drawerBackdrop) closeDrawer(); });

// ---------- Cached lookups ----------

async function getOwners() {
  if (!state.cache.owners) state.cache.owners = await api('/owners');
  return state.cache.owners;
}
async function getStaffList() {
  if (!state.cache.staff) state.cache.staff = await api('/staff');
  return state.cache.staff;
}
async function getCustomersList() {
  if (!state.cache.customers) state.cache.customers = await api('/customers');
  return state.cache.customers;
}
async function getItemTypes() {
  // Admin uses the /all variant so disabled item types stay visible and
  // editable here (public/customer views only ever see the active ones).
  if (!state.cache.itemTypes) state.cache.itemTypes = await api('/inventory/item-types/all');
  return state.cache.itemTypes;
}
async function getAllBookings(force) {
  if (!state.cache.bookings || force) state.cache.bookings = await api('/bookings');
  return state.cache.bookings;
}
function invalidateBookings() { state.cache.bookings = null; }

// ============================================================
// DASHBOARD
// ============================================================

async function viewDashboard(root) {
  root.innerHTML = `<div class="empty">Assembling today's manifest…</div>`;

  const [bookings, chatInbox, itemTypes, businessSettings] = await Promise.all([
    getAllBookings(true),
    api('/chat').catch(() => []),
    getItemTypes(),
    api('/settings/business').catch(() => null),
  ]);

  const today = todayISO();
  const pending = bookings.filter((b) => b.status === 'pending_review');
  const jobsToday = bookings.filter((b) => b.event_date?.slice(0, 10) === today && ['confirmed', 'ongoing'].includes(b.status));
  const paymentProofsPending = bookings.filter((b) => b.payment_status === 'pending_verification');
  const refundsPending = bookings.filter((b) => b.payment_status === 'refund_pending');
  const unreadChats = chatInbox.reduce((sum, t) => sum + Number(t.unread_count || 0), 0);

  // Low stock: any item type where 7-day-lookahead availability is thin.
  const lowStockThreshold = 3;
  const availabilityChecks = await Promise.all(
    itemTypes.map((it) =>
      api(`/inventory/availability?item_type_id=${it.id}&start_date=${today}&end_date=${today}`)
        .then((a) => ({ ...it, available: a.available }))
        .catch(() => ({ ...it, available: null }))
    )
  );
  const lowStock = availabilityChecks.filter((a) => a.available != null && a.available <= lowStockThreshold);

  root.innerHTML = `
    <div class="manifest">
      <div class="manifest-head">
        <span class="stamp">Manifest</span>
        <span class="date mono">${fmtDate(today)}</span>
      </div>
      <div class="manifest-line">
        <span class="label">Pending approvals</span>
        <span class="figure ${pending.length ? 'hot' : 'zero'}">${pending.length}</span>
        <a class="jump" data-jump="bookings" data-tab="pending_review">view →</a>
      </div>
      <div class="manifest-line">
        <span class="label">Jobs today</span>
        <span class="figure ${jobsToday.length ? '' : 'zero'}">${jobsToday.length}</span>
        <a class="jump" data-jump="bookings" data-tab="">view →</a>
      </div>
      <div class="manifest-line">
        <span class="label">Low-stock item types</span>
        <span class="figure ${lowStock.length ? 'hot' : 'zero'}">${lowStock.length}</span>
        <a class="jump" data-jump="inventory">view →</a>
      </div>
      <div class="manifest-line">
        <span class="label">Unread chat messages</span>
        <span class="figure ${unreadChats ? 'hot' : 'zero'}">${unreadChats}</span>
        <a class="jump" data-jump="chat">view →</a>
      </div>
      <div class="manifest-line">
        <span class="label">Payment proofs to review</span>
        <span class="figure ${paymentProofsPending.length ? 'hot' : 'zero'}">${paymentProofsPending.length}</span>
        <a class="jump" data-jump="bookings" data-tab="">view →</a>
      </div>
      <div class="manifest-line">
        <span class="label">Refunds pending</span>
        <span class="figure ${refundsPending.length ? 'hot' : 'zero'}">${refundsPending.length}</span>
        <a class="jump" data-jump="bookings" data-tab="">view →</a>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <h3>Awaiting your review</h3>
        <p class="hint">Nothing here confirms itself - every one of these needs an approve or reject.</p>
        ${pending.length ? pending.slice(0, 6).map((b) => `
          <div class="manifest-line" style="cursor:pointer" data-open-booking="${b.id}">
            <span class="label">#${b.id} · ${esc(b.customer_name)} · ${fmtDate(b.event_date)}</span>
            <span class="figure">${money(b.total_due)}</span>
          </div>`).join('') : `<div class="empty">Nothing waiting on you right now.</div>`}
      </div>
      <div class="panel">
        <h3>Today's jobs</h3>
        <p class="hint">Confirmed or ongoing bookings scheduled for today.</p>
        ${jobsToday.length ? jobsToday.map((b) => `
          <div class="manifest-line" style="cursor:pointer" data-open-booking="${b.id}">
            <span class="label">#${b.id} · ${esc(b.customer_name)}</span>
            ${statusBadge(b.status)}
          </div>`).join('') : `<div class="empty">No jobs scheduled today.</div>`}
      </div>
    </div>

    ${lowStock.length ? `
    <div class="panel">
      <h3>Running low</h3>
      <p class="hint">7-day availability at or below ${lowStockThreshold} units.</p>
      ${lowStock.map((it) => `
        <div class="manifest-line">
          <span class="label">${esc(it.name)}</span>
          <span class="figure hot">${it.available} left</span>
        </div>`).join('')}
    </div>` : ''}

    <div class="panel">
      <h3>Shop location <a class="jump" data-jump="location" style="float:right;">edit →</a></h3>
      <p class="hint">Center point every delivery quote is measured from.</p>
      ${businessSettings?.business_lat != null
        ? `<div class="empty">Shop address on file: <strong>${escapeHtml(businessSettings.business_address || `${Number(businessSettings.business_lat).toFixed(5)}, ${Number(businessSettings.business_lng).toFixed(5)}`)}</strong> - delivery radius ${Number(businessSettings.max_delivery_radius_km) || 20}km.</div>`
        : `<div class="empty">No shop location set yet - <a class="jump" data-jump="location">set it up under Shop Location</a>.</div>`}
    </div>
  `;

  root.querySelectorAll('[data-open-booking]').forEach((el) =>
    el.addEventListener('click', () => openBookingDrawer(Number(el.dataset.openBooking)))
  );
  root.querySelectorAll('[data-jump]').forEach((el) =>
    el.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(el.dataset.jump, { tab: el.dataset.tab });
    })
  );
}

// ============================================================
// BOOKINGS
// ============================================================

const BOOKING_TABS = [
  ['', 'All'], ['inquiry', 'Inquiry'], ['pending_review', 'Pending Review'],
  ['confirmed', 'Confirmed'], ['ongoing', 'Ongoing'], ['completed', 'Completed'],
  ['rejected', 'Rejected'], ['cancelled', 'Cancelled'], ['no_show', 'No-show'],
];

async function viewBookings(root, params = {}) {
  const activeTab = params.tab ?? '';
  root.innerHTML = `
    <div class="tabs" id="booking-tabs">
      ${BOOKING_TABS.map(([val, label]) => `<button class="tab ${val === activeTab ? 'active' : ''}" data-tab="${val}">${label}</button>`).join('')}
    </div>
    <div id="booking-table"><div class="empty">Loading…</div></div>
  `;

  async function loadTab(tab) {
    const path = tab ? `/bookings?status=${tab}` : '/bookings';
    const rows = await api(path);
    const bookingTable = document.getElementById('booking-table');
    if (!bookingTable) return;
    const bulkStatusOptions = ['ongoing', 'completed', 'cancelled', 'no_show']
      .map((status) => `<option value="${status}">${status.replace('_', ' ')}</option>`)
      .join('');
    bookingTable.innerHTML = `
      <div class="action-row" style="margin:10px 0 14px; align-items:center; gap:8px; flex-wrap:wrap;">
        <label style="font-size:12px; color:var(--muted);"><input type="checkbox" id="booking-select-all" /> Select all</label>
        <select id="booking-bulk-status" style="min-width:150px;">
          <option value="">Bulk action…</option>
          ${bulkStatusOptions}
        </select>
        <button class="btn small" id="booking-bulk-apply" type="button">Apply to selected</button>
      </div>
      ${table(
        ['Select', 'ID', 'Event date', 'Customer', 'Status', 'Payment', 'Total due'],
        rows,
        (b) => `<tr data-id="${b.id}">
          <td><input type="checkbox" class="booking-bulk-checkbox" value="${b.id}" /></td>
          <td class="mono">#${b.id}</td>
          <td>${fmtDate(b.event_date)}</td>
          <td>${esc(b.customer_name)}</td>
          <td>${statusBadge(b.status)}</td>
          <td>${esc(b.payment_status)}</td>
          <td class="money">${money(b.total_due)}</td>
        </tr>`
      )}
    `;

    document.getElementById('booking-select-all')?.addEventListener('change', (e) => {
      const checked = e.target.checked;
      document.querySelectorAll('.booking-bulk-checkbox').forEach((box) => { box.checked = checked; });
    });

    document.getElementById('booking-bulk-apply')?.addEventListener('click', async () => {
      const status = document.getElementById('booking-bulk-status')?.value;
      const ids = [...document.querySelectorAll('.booking-bulk-checkbox:checked')].map((box) => Number(box.value));
      if (!status) {
        toast('Choose a bulk status first.', 'error');
        return;
      }
      if (!ids.length) {
        toast('Select at least one booking first.', 'error');
        return;
      }

      try {
        const result = await api('/bookings/bulk-status', {
          method: 'PATCH',
          body: { ids, status },
        });
        toast(`Updated ${result.updated.length} booking(s).`, 'ok');
        loadTab(tab);
      } catch (err) {
        toast(err.message || 'Bulk update failed.', 'error');
      }
    });

    document.querySelectorAll('#booking-table tr[data-id]').forEach((tr) =>
      tr.addEventListener('click', (event) => {
        if (event.target.closest('input[type="checkbox"]')) return;
        openBookingDrawer(Number(tr.dataset.id));
      })
    );
  }

  root.querySelectorAll('#booking-tabs .tab').forEach((btn) =>
    btn.addEventListener('click', () => {
      root.querySelectorAll('#booking-tabs .tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      loadTab(btn.dataset.tab);
    })
  );

  loadTab(activeTab);
}

async function openBookingDrawer(id) {
  openDrawer(`<div class="empty">Loading booking…</div>`);
  const [booking, staffList, businessSettings, damageReports, qrCodes] = await Promise.all([
    api(`/bookings/${id}`), getStaffList(), api('/settings/business'),
    api(`/damage-reports?booking_id=${id}`).catch(() => []),
    // Active QR codes only - same list the "confirm with payment details"
    // step (PATCH /:id/review) validates payment_qr_code_id against.
    api('/settings/payment-qr-codes').catch(() => []),
  ]);
  renderBookingDrawer(booking, staffList, businessSettings, damageReports, qrCodes);
}

function renderBookingDrawer(b, staffList, businessSettings = {}, damageReports = [], qrCodes = []) {
  const damageReportsList = `
    <h3 style="font-size:14px;">Damage reports on file</h3>
    <div id="damage-reports-list">
      ${damageReports.length ? damageReports.map(damageReportRow).join('') : '<div class="empty">None logged.</div>'}
    </div>`;
  const itemsRows = (b.items || []).map((i) => `
    <div class="manifest-line">
      <span class="label">${esc(i.item_type_name)} × ${i.quantity} (${i.days_rented}d)</span>
      <span class="figure">${money(i.rate_used * i.quantity * i.days_rented)}</span>
    </div>`).join('') || `<div class="empty">No items.</div>`;

  const staffRows = (b.staff || []).map((s) => {
    const dropoffCount = (s.dropoff_photo_urls || []).length;
    const pickupCount = (s.pickup_photo_urls || []).length;
    const photoNote = [
      dropoffCount ? `<a href="#" class="stage-photo-link" data-urls='${esc(JSON.stringify(s.dropoff_photo_urls))}'>${dropoffCount} drop-off photo${dropoffCount > 1 ? 's' : ''}</a>` : '',
      pickupCount ? `<a href="#" class="stage-photo-link" data-urls='${esc(JSON.stringify(s.pickup_photo_urls))}'>${pickupCount} pickup photo${pickupCount > 1 ? 's' : ''}</a>` : '',
    ].filter(Boolean).join(' · ');
    return `
    <div class="manifest-line">
      <span class="label">${esc(s.staff_name)} · ${esc(s.job_type)}${photoNote ? `<br><span class="hint">${photoNote}</span>` : ''}</span>
      <span class="figure">${badge(s.job_status.replace('_', ' '), 'status-confirmed')}</span>
    </div>`;
  }).join('') || `<div class="empty">No staff assigned yet.</div>`;

  const refundPanel = (b.payment_status === 'refund_pending' || b.payment_status === 'refunded') ? `
    <hr class="divider" />
    <h3 style="font-size:14px;">Refund status</h3>
    <div class="panel" style="margin:0;">
      <p class="hint">${b.payment_status === 'refund_pending' ? 'Refund waiting to be processed.' : 'Refund already processed.'}</p>
      <div class="kv">
        <span class="k">Current payment status</span><span class="v">${esc(b.payment_status)}</span>
        <span class="k">Deposit paid</span><span class="v money">${money(b.deposit_paid)}</span>
        <span class="k">Cancellation fee held</span><span class="v money">${money(b.cancellation_fee_amount)}</span>
      </div>
      ${b.payment_status === 'refund_pending' ? `
        <div class="inline-form">
          <div><label>Refund amount ₱</label><input type="number" id="refund-amount" min="0" step="0.01" value="${Number(b.deposit_paid || 0) - Number(b.cancellation_fee_amount || 0)}" /></div>
          <div><label>Method</label><select id="refund-method">
            <option value="gcash">GCash</option>
            <option value="maya">Maya</option>
            <option value="bank_transfer">Bank transfer</option>
            <option value="cash">Cash</option>
            <option value="other">Other</option>
          </select></div>
          <div><label>Reference</label><input type="text" id="refund-reference" placeholder="e.g. 123456789" /></div>
        </div>
        <label>Notes</label>
        <textarea id="refund-notes" placeholder="Optional refund notes"></textarea>
        <div class="action-row"><button class="btn good" id="record-refund-btn">Record refund</button></div>
      ` : ''}
    </div>` : '';

  // "Call customer" checklist - only relevant before a booking has been
  // decided on (matches the window PATCH /:id/call-confirmation accepts).
  const callSection = (b.status === 'inquiry' || b.status === 'pending_review') ? `
    <h3 style="font-size:14px;">Call customer</h3>
    <div class="kv">
      <span class="k">Number to call</span>
      <span class="v">${b.contact_number ? `<a href="tel:${esc(b.contact_number.replace(/\s+/g, ''))}">${esc(b.contact_number)}</a>` : 'No number on file'}</span>
    </div>
    ${b.call_confirmed_at
      ? `<p class="hint">✅ Called ${fmtDate(b.call_confirmed_at)}</p>`
      : `<p class="hint weather-flag-warning">⚠️ Not called yet - confirm order details before approving.</p>`}
    <label>Notes (what was discussed/negotiated - optional)</label>
    <textarea id="call-notes-input" placeholder="e.g. confirmed guest count, wants delivery by 2pm">${esc(b.call_notes || '')}</textarea>
    <div class="action-row"><button class="btn" id="mark-called-btn">Mark as called</button></div>
    <hr class="divider" />` : '';

  const safetySection = b.fulfillment_method === 'delivery' && (b.status === 'inquiry' || b.status === 'pending_review') ? `
    <h3 style="font-size:14px;">Delivery location safety</h3>
    <p class="hint">Check the pin/address before assigning a crew. Confirm road access, parking, terrain, and whether the crew can safely load and unload there.</p>
    ${b.delivery_lat != null && b.delivery_lng != null
      ? `<div id="delivery-safety-map" style="height:220px; margin:10px 0; border:1px solid var(--line); border-radius:8px;"></div>
         <a class="jump" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${b.delivery_lat},${b.delivery_lng}`)}" target="_blank" rel="noopener">Open destination in Google Maps</a>`
      : '<p class="hint weather-flag-warning">No map pin is saved. Verify the typed address carefully before accepting delivery.</p>'}
    <div class="kv">
      <span class="k">Current decision</span><span class="v">${esc((b.delivery_safety_status || 'pending').replace('_', ' '))}</span>
      <span class="k">Notes</span><span class="v">${esc(b.delivery_safety_notes || 'None')}</span>
    </div>
    <textarea id="safety-notes-input" placeholder="e.g. narrow road, confirm parking with customer">${esc(b.delivery_safety_notes || '')}</textarea>
    <div class="action-row">
      <button class="btn good" id="mark-location-safe-btn">Mark location safe</button>
      <button class="btn danger" id="mark-location-unsafe-btn">Decline location</button>
      <button class="btn" id="mark-location-review-btn">Needs more review</button>
    </div>
    <hr class="divider" />` : '';

  // Rejecting requires a reason (PATCH /:id/reject 400s without one, and
  // it's a fresh, customer-facing note per rejection - not the internal
  // "review notes" field above, which stays untouched by this). The
  // button starts disabled and only enables once something's typed, so
  // there's no way to fire off a blank/whitespace-only rejection from the
  // UI either. Available from 'inquiry' or 'pending_review', same window
  // the endpoint itself allows.
  const rejectSection = (b.status === 'inquiry' || b.status === 'pending_review') ? `
    <hr class="divider" />
    <h3 style="font-size:14px;">Reject booking</h3>
    <label>Reason (shown to the customer)</label>
    <textarea id="reject-reason" placeholder="e.g. we're already booked for other events that date"></textarea>
    <div class="action-row"><button class="btn danger" id="reject-btn" disabled>Reject booking</button></div>` : '';

  let actions = '';
  if (b.status === 'pending_review') {
    // Approving is now also the "confirm with payment details" step: admin
    // picks the QR code to show the customer and (for delivery bookings)
    // finalizes the delivery fee. total_due is recomputed server-side from
    // the booking's own subtotal/labor_fee - this form never sends a total.
    // The server hard-requires call_confirmed_at before an approve
    // decision, so the button stays disabled until a call is logged.
    const qrOptions = qrCodes.length
      ? qrCodes.map((q) => `<option value="${q.id}">${esc(q.provider)}${q.account_name ? ` - ${esc(q.account_name)}` : ''}</option>`).join('')
      : '<option value="">No active QR codes - add one under Settings first</option>';
    actions = `
      ${callSection}${safetySection}
      <label>Review notes (internal only)</label>
      <textarea id="review-notes" placeholder="e.g. checked address, no issues"></textarea>
      <hr class="divider" />
      <h3 style="font-size:14px;">Confirm with payment details</h3>
      <div class="inline-form">
        <div>
          <label>Payment method</label>
          <select id="confirm-payment-method">
            <option value="gcash">GCash</option>
            <option value="maya">Maya</option>
            <option value="bank_transfer">Bank transfer</option>
          </select>
        </div>
        <div>
          <label>QR code to show customer</label>
          <select id="confirm-qr-code">${qrOptions}</select>
        </div>
        ${b.fulfillment_method === 'delivery' ? `
        <div>
          <label>Delivery fee ₱</label>
          <input type="number" id="confirm-delivery-fee" min="0" step="0.01" value="${b.delivery_fee ?? ''}" placeholder="e.g. 500" />
        </div>` : ''}
      </div>
      <p class="hint">Item subtotal ${money(b.subtotal)}${b.fulfillment_method === 'delivery' ? ' + delivery fee' : ''}${Number(b.labor_fee) > 0 ? ` + labor fee ${money(b.labor_fee)}` : ''} - total due is recalculated by the server when you approve.</p>
      ${!b.call_confirmed_at || (b.fulfillment_method === 'delivery' && b.delivery_safety_status !== 'safe') ? `
      <div class="call-warning weather-flag-warning" id="approve-call-warning" style="margin:8px 0;">
        ⚠️ ${!b.call_confirmed_at ? 'Log a confirmation call' : ''}${!b.call_confirmed_at && b.fulfillment_method === 'delivery' && b.delivery_safety_status !== 'safe' ? ' and ' : ''}${b.fulfillment_method === 'delivery' && b.delivery_safety_status !== 'safe' ? 'mark the delivery location safe' : ''} before approval.
      </div>` : ''}
      <div class="action-row">
        <button class="btn good" id="approve-btn" ${!b.call_confirmed_at || (b.fulfillment_method === 'delivery' && b.delivery_safety_status !== 'safe') ? 'disabled title="Complete the call and location-safety review first"' : ''}>Approve booking</button>
      </div>
      ${rejectSection}`;
  } else if (b.status === 'inquiry') {
    actions = callSection + rejectSection;
  } else if (b.status === 'confirmed') {
    actions = `
      <div class="action-row">
        <button class="btn primary" id="mark-ongoing-btn">Mark as ongoing (delivered)</button>
        <button class="btn danger" id="mark-cancelled-btn">Cancel booking</button>
        <button class="btn danger" id="mark-no-show-btn">Mark no-show</button>
      </div>
      <hr class="divider" />
      <h3 style="font-size:14px;">Assign delivery staff</h3>
      <div class="inline-form">
        <div><label>Staff</label><select id="assign-staff">${staffList.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
        <div><label>Job type</label><select id="assign-job-type">
          <option value="delivery">Delivery</option><option value="pickup">Pickup</option>
          <option value="setup">Setup</option><option value="teardown">Teardown</option>
        </select></div>
        <div><label>Pay ₱</label><input type="number" id="assign-pay" min="0" /></div>
        <button class="btn" id="assign-btn">Assign</button>
      </div>`;
  } else if (b.status === 'ongoing') {
    actions = `
      <div class="action-row">
        <button class="btn good" id="mark-completed-btn">Mark completed (materials returned)</button>
        <button class="btn danger" id="mark-cancelled-btn">Cancel booking</button>
      </div>
      <p class="hint" style="margin-top:-4px;">Only mark this once the tables/chairs are physically back - this is what frees the units for other customers' dates. Until you do, the calendar keeps showing them as unavailable, even past the original rental date.</p>
      <hr class="divider" />
      <h3 style="font-size:14px;">ID collateral</h3>
      <div class="kv"><span class="k">Held</span><span class="v">${b.id_held ? esc(b.id_held) : 'Not recorded'}</span></div>
      <div class="kv"><span class="k">Returned</span><span class="v">${b.id_returned ? 'Yes' : 'No'}</span></div>
      <div class="action-row">
        <input type="text" id="id-held-input" placeholder="e.g. Driver's License" style="flex:2;" />
        <button class="btn small" id="mark-id-held-btn">Mark held</button>
        <button class="btn small good" id="mark-id-returned-btn">Mark returned</button>
      </div>
      <hr class="divider" />
      ${damageReportsList}
      <h3 style="font-size:14px;">Log damage (optional)</h3>
      <div class="inline-form">
        <div style="flex:2;"><label>Description</label><input type="text" id="damage-desc" /></div>
        <div><label>Charge ₱</label><input type="number" id="damage-charge" min="0" /></div>
        <button class="btn danger small" id="log-damage-btn">Log</button>
      </div>
      <label class="terms-check" style="margin-top:6px;"><input type="checkbox" id="damage-waived" /> Waive this charge (courtesy - no charge to customer)</label>`;
  } else if (b.status === 'completed') {
    const windowHours = businessSettings?.damage_report_window_hours;
    const alreadyClosed = !!b.damage_window_closed_at;
    actions = `
      <p class="hint" style="margin-top:14px;">Earnings for this booking have been split - see the Earnings tab for each owner's share.</p>
      <hr class="divider" />
      <h3 style="font-size:14px;">Damage-report window</h3>
      ${alreadyClosed
        ? `<p class="hint">Closed ${fmtDate(b.damage_window_closed_at)} - no damage report was filed, this booking is settled.</p>`
        : `<p class="hint">Open. Auto-closes ${windowHours ? `${windowHours}h` : ''} after completion if no damage report is filed by then (checked hourly).</p>
           <div class="action-row"><button class="btn small" id="close-damage-window-btn">Close now (no damage found)</button></div>`}
      <hr class="divider" />
      ${damageReportsList}
      <h3 style="font-size:14px;">Log damage (optional)</h3>
      <div class="inline-form">
        <div style="flex:2;"><label>Description</label><input type="text" id="damage-desc" /></div>
        <div><label>Charge ₱</label><input type="number" id="damage-charge" min="0" /></div>
        <button class="btn danger small" id="log-damage-btn" ${alreadyClosed ? 'disabled title="Window already closed"' : ''}>Log</button>
      </div>
      <label class="terms-check" style="margin-top:6px;"><input type="checkbox" id="damage-waived" ${alreadyClosed ? 'disabled' : ''} /> Waive this charge (courtesy - no charge to customer)</label>`;
  }

  openDrawer(`
    <h2>Booking #${b.id}</h2>
    <div class="sub">${fmtDate(b.event_date)} · ${statusBadge(b.status)}</div>

    <div class="kv">
      <span class="k">Customer</span><span class="v">${esc(b.customer_name)}</span>
      <span class="k">Contact</span><span class="v">${esc(b.contact_number || '-')}</span>
      <span class="k">Address</span><span class="v">${esc(b.delivery_address || b.customer_address || '-')}</span>
      <span class="k">Payment</span><span class="v">${esc(b.payment_status)} ${b.payment_method ? `(${esc(b.payment_method)})` : ''}</span>
      <span class="k">Deposit paid</span><span class="v money">${money(b.deposit_paid)}</span>
      <span class="k">Damage deposit</span><span class="v money">${money(b.damage_deposit)}</span>
      ${Number(b.seasonal_surcharge_amount) > 0 ? `<span class="k">Seasonal surcharge</span><span class="v money">${money(b.seasonal_surcharge_amount)} (${b.seasonal_surcharge_percent}%)</span>` : ''}
      <span class="k">Total due</span><span class="v money">${money(b.total_due)}</span>
      ${b.payment_qr_provider ? `<span class="k">Payment QR shown to customer</span><span class="v">${esc(b.payment_qr_provider)}${b.payment_qr_account_name ? ` - ${esc(b.payment_qr_account_name)}` : ''}</span>` : ''}
      ${b.proof_of_payment_url ? `<span class="k">Payment proof</span><span class="v"><a href="/payments/file/${esc(b.proof_of_payment_url)}" target="_blank">view file</a></span>` : ''}
      ${b.review_notes ? `<span class="k">Review notes</span><span class="v">${esc(b.review_notes)}</span>` : ''}
      ${b.rejection_note ? `<span class="k">Rejection reason (customer sees this)</span><span class="v">${esc(b.rejection_note)}</span>` : ''}
      ${Number(b.cancellation_fee_amount) > 0 ? `<span class="k">${b.status === 'no_show' ? 'No-show fee kept' : 'Cancellation fee kept'}</span><span class="v money bad">${money(b.cancellation_fee_amount)}</span>` : ''}
    </div>

    <div class="action-row">
      <button class="btn" id="print-quotation-btn">${b.payment_status === 'paid' ? 'Print receipt' : 'Print quotation'}</button>
    </div>
    ${b.payment_status === 'pending_verification' ? `
      <div class="panel" style="margin-top:10px;">
        <strong>Payment proof awaiting review</strong>
        <p class="hint">The customer uploaded proof, but payment is not recorded as paid until you verify it.</p>
        <textarea id="payment-rejection-note" placeholder="Required only when rejecting the proof"></textarea>
        <div class="action-row">
          <button class="btn good" id="verify-payment-btn">Verify payment</button>
          <button class="btn danger" id="reject-payment-btn">Reject proof</button>
        </div>
      </div>` : ''}
    <div id="booking-weather-note" style="margin:6px 0;"></div>
    ${refundPanel}

    <hr class="divider" />
    <h3 style="font-size:14px;">Items</h3>
    ${itemsRows}

    <hr class="divider" />
    <h3 style="font-size:14px;">Floor plan</h3>
    <div id="booking-layout-panel"><div class="empty">Loading…</div></div>

    <hr class="divider" />
    <h3 style="font-size:14px;">Delivery staff</h3>
    ${staffRows}

    <hr class="divider" />
    <h3 style="font-size:14px;">Item count (QR scans)</h3>
    <div id="scan-summary-panel"><div class="empty">Loading…</div></div>

    <hr class="divider" />
    ${actions}
  `);

  if (b.delivery_lat != null && b.delivery_lng != null && typeof L !== 'undefined') {
    window.bookingSafetyMapInstance?.remove();
    const mapEl = document.getElementById('delivery-safety-map');
    if (mapEl) {
      window.bookingSafetyMapInstance = L.map(mapEl).setView([Number(b.delivery_lat), Number(b.delivery_lng)], 16);
      L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', { attribution: 'Tiles &copy; Esri' }).addTo(window.bookingSafetyMapInstance);
      L.marker([Number(b.delivery_lat), Number(b.delivery_lng)]).addTo(window.bookingSafetyMapInstance).bindPopup('Customer delivery location').openPopup();
      if (businessSettings.business_lat != null && businessSettings.business_lng != null) {
        const shopPoint = [Number(businessSettings.business_lat), Number(businessSettings.business_lng)];
        L.marker(shopPoint).addTo(window.bookingSafetyMapInstance).bindPopup('Shop / warehouse');
        const radiusKm = Number(businessSettings.max_delivery_radius_km) || 20;
        L.circle(shopPoint, { radius: radiusKm * 1000, color: '#d97706', fillOpacity: 0.06 }).addTo(window.bookingSafetyMapInstance);
        window.bookingSafetyMapInstance.fitBounds([shopPoint, [Number(b.delivery_lat), Number(b.delivery_lng)]], { padding: [30, 30] });
      }
    }
  }

  document.querySelectorAll('.stage-photo-link').forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const urls = JSON.parse(a.dataset.urls || '[]');
      openDrawer(`
        <h2>Stage photos</h2>
        ${urls.map((u) => `<img src="${esc(u)}" style="width:100%; margin-bottom:10px; border-radius:8px;" />`).join('') || '<div class="empty">No photos.</div>'}
      `);
    })
  );

  (async () => {
    const panel = document.getElementById('booking-layout-panel');
    try {
      const layouts = await api(`/layouts/booking/${b.id}`);
      panel.innerHTML = layouts.length
        ? layouts.map((l) => `
          <div class="manifest-line">
            <span class="label">${esc(l.name)}<br><span class="hint">${(l.layout_data?.venue?.w ?? '?')} × ${(l.layout_data?.venue?.h ?? '?')} ft · updated ${fmtDate(l.updated_at)}</span></span>
            <span class="figure"><a class="jump" href="/layout-designer.html?id=${l.id}" target="_blank" rel="noopener">Open ↗</a></span>
          </div>`).join('')
        : '<div class="empty">Customer hasn\'t sketched a floor plan for this booking yet.</div>';
    } catch {
      panel.innerHTML = '<div class="empty">Could not load floor plan.</div>';
    }
  })();

  (async () => {
    const panel = document.getElementById('scan-summary-panel');
    try {
      const rows = await api(`/staff/jobs/${b.id}/scan-summary`);
      panel.innerHTML = rows.length
        ? rows.map((r) => `
          <div class="manifest-line">
            <span class="label">${esc(r.item_type_name)}</span>
            <span class="figure">${r.scanned_out_count}/${r.expected_quantity} out · ${r.scanned_in_count}/${r.expected_quantity} in
              ${r.short_on_return ? '<span class="badge held-no">short on return</span>' : ''}
            </span>
          </div>`).join('')
        : '<div class="empty">No items to scan.</div>';
    } catch (err) {
      panel.innerHTML = '<div class="empty">No scan data yet.</div>';
    }
  })();

  document.getElementById('print-quotation-btn')?.addEventListener('click', () => {
    openQuotationDocument({
      breakdown: breakdownFromBooking(b),
      bookingRef: `#${b.id}`,
      customerName: b.customer_name,
      eventDate: b.event_date,
      isReceipt: b.payment_status === 'paid',
      amountPaid: b.payment_status === 'paid' ? b.deposit_paid || b.total_due : null,
    });
  });
  document.getElementById('verify-payment-btn')?.addEventListener('click', () => verifyPayment(b.id, 'approve'));
  document.getElementById('reject-payment-btn')?.addEventListener('click', () => verifyPayment(b.id, 'reject'));
  document.getElementById('record-refund-btn')?.addEventListener('click', () => recordRefund(b.id));

  // Weather advisory (new feature) - helps admin decide on tent add-ons,
  // crew prep, etc. while reviewing/managing a booking.
  (async () => {
    const note = document.getElementById('booking-weather-note');
    if (!note || !b.event_date) return;
    try {
      const lat = b.delivery_lat ? `&lat=${b.delivery_lat}&lng=${b.delivery_lng}` : '';
      const forecast = await api(`/weather/forecast?date=${b.event_date}${lat}`);
      if (!forecast.available) return;
      const f = forecast.forecast;
      const flags = forecast.advisory
        .filter((a) => a.level !== 'ok')
        .map((a) => `<div class="weather-flag weather-flag-${a.level}">${esc(a.message)}</div>`).join('');
      note.innerHTML = `<div class="weather-card"><strong>${esc(f.condition)}</strong> - ${f.temp_min_c}°-${f.temp_max_c}°C, rain ${f.rain_chance_percent}%, wind gusts ${f.wind_gust_kmh} km/h${flags}</div>`;
    } catch { /* non-fatal */ }
  })();

  // The call-confirmation gate is now enforced server-side (PATCH
  // /:id/review 409s an approve without call_confirmed_at) - the button is
  // simply disabled client-side to match (see the pending_review block
  // above), no separate "approve anyway" override needed.
  document.getElementById('approve-btn')?.addEventListener('click', () => reviewBooking(b.id, 'approve'));
  // Reject button stays disabled until a non-blank reason is typed -
  // mirrors the 400 PATCH /:id/reject already enforces server-side, so
  // there's no path (fast click, whitespace, etc.) to a blank rejection.
  const rejectReasonInput = document.getElementById('reject-reason');
  const rejectBtn = document.getElementById('reject-btn');
  rejectReasonInput?.addEventListener('input', () => {
    rejectBtn.disabled = !rejectReasonInput.value.trim();
  });
  rejectBtn?.addEventListener('click', () => rejectBooking(b.id, rejectReasonInput.value.trim()));
  document.getElementById('mark-called-btn')?.addEventListener('click', () => markCallConfirmed(b.id));
  document.getElementById('mark-location-safe-btn')?.addEventListener('click', () => reviewLocationSafety(b.id, 'safe'));
  document.getElementById('mark-location-unsafe-btn')?.addEventListener('click', () => reviewLocationSafety(b.id, 'unsafe'));
  document.getElementById('mark-location-review-btn')?.addEventListener('click', () => reviewLocationSafety(b.id, 'needs_review'));
  document.getElementById('mark-ongoing-btn')?.addEventListener('click', () => setBookingStatus(b.id, 'ongoing'));
  document.getElementById('mark-completed-btn')?.addEventListener('click', () => setBookingStatus(b.id, 'completed'));
  document.getElementById('mark-cancelled-btn')?.addEventListener('click', () => setBookingStatus(b.id, 'cancelled'));
  document.getElementById('mark-no-show-btn')?.addEventListener('click', () => {
    if (confirm(`Mark booking #${b.id} as a no-show? This will charge the configured no-show fee against the deposit and can't be undone.`)) {
      setBookingStatus(b.id, 'no_show');
    }
  });
  document.getElementById('assign-btn')?.addEventListener('click', () => assignStaff(b.id));
  document.getElementById('mark-id-held-btn')?.addEventListener('click', () => markIdCollateral(b.id, false));
  document.getElementById('mark-id-returned-btn')?.addEventListener('click', () => markIdCollateral(b.id, true));
  document.getElementById('log-damage-btn')?.addEventListener('click', () => logDamage(b.id));
  document.getElementById('close-damage-window-btn')?.addEventListener('click', () => closeDamageWindow(b.id));
  document.querySelectorAll('#damage-reports-list [data-damage-id]').forEach(wireDamageReportRow);
}

async function reviewLocationSafety(id, decision) {
  const notes = document.getElementById('safety-notes-input')?.value || null;
  try {
    await api(`/bookings/${id}/location-safety`, { method: 'PATCH', body: { decision, notes } });
    toast(`Delivery location marked ${decision.replace('_', ' ')}.`, decision === 'safe' ? 'ok' : '');
    invalidateBookings();
    await openBookingDrawer(id);
  } catch (err) { toast(err.message, 'err'); }
}

async function markCallConfirmed(id) {
  const notes = document.getElementById('call-notes-input')?.value || null;
  try {
    await api(`/bookings/${id}/call-confirmation`, { method: 'PATCH', body: { notes } });
    toast(`Booking #${id} - call logged.`, 'ok');
    invalidateBookings();
    // Refresh the drawer in place (rather than closing it) so the admin can
    // go straight on to Approve/Reject with the warning now cleared.
    await openBookingDrawer(id);
  } catch (err) { toast(err.message, 'err'); }
}

async function reviewBooking(id, decision) {
  const review_notes = document.getElementById('review-notes')?.value || null;
  const body = { decision, review_notes };

  if (decision === 'approve') {
    // "Confirm with payment details" - see PATCH /:id/review in
    // routes/bookings.js, which validates these and recomputes total_due
    // server-side rather than trusting anything sent here.
    body.payment_method = document.getElementById('confirm-payment-method')?.value;
    const qrValue = document.getElementById('confirm-qr-code')?.value;
    body.payment_qr_code_id = qrValue ? Number(qrValue) : null;
    const feeInput = document.getElementById('confirm-delivery-fee');
    if (feeInput) body.delivery_fee = feeInput.value === '' ? 0 : Number(feeInput.value);
  }

  try {
    await api(`/bookings/${id}/review`, { method: 'PATCH', body });
    toast(`Booking #${id} ${decision === 'approve' ? 'approved' : 'rejected'}.`, 'ok');
    invalidateBookings();
    closeDrawer();
    reRenderCurrentView();
  } catch (err) { toast(err.message, 'err'); }
}

async function verifyPayment(id, decision) {
  const rejection_note = document.getElementById('payment-rejection-note')?.value || null;
  try {
    await api(`/payments/${id}/verify`, { method: 'PATCH', body: { decision, rejection_note } });
    toast(decision === 'approve' ? 'Payment verified.' : 'Payment proof rejected.', decision === 'approve' ? 'ok' : '');
    invalidateBookings();
    await openBookingDrawer(id);
  } catch (err) { toast(err.message, 'err'); }
}

async function recordRefund(bookingId) {
  const amountInput = document.getElementById('refund-amount');
  const methodInput = document.getElementById('refund-method');
  const referenceInput = document.getElementById('refund-reference');
  const notesInput = document.getElementById('refund-notes');
  const amount = Number(amountInput?.value ?? 0);
  const method = methodInput?.value || 'gcash';

  if (!Number.isFinite(amount) || amount <= 0) {
    toast('Enter a valid refund amount.', 'error');
    return;
  }

  try {
    await api(`/payments/${bookingId}/refund`, {
      method: 'PATCH',
      body: {
        status: 'refunded',
        amount,
        method,
        reference_number: referenceInput?.value || null,
        notes: notesInput?.value || null,
      },
    });
    toast('Refund recorded.', 'ok');
    invalidateBookings();
    await openBookingDrawer(bookingId);
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function rejectBooking(id, reason) {
  if (!reason) return; // button should already be disabled in this case - belt and suspenders
  try {
    await api(`/bookings/${id}/reject`, { method: 'PATCH', body: { reason } });
    toast(`Booking #${id} rejected.`, 'ok');
    invalidateBookings();
    closeDrawer();
    reRenderCurrentView();
  } catch (err) { toast(err.message, 'err'); }
}
async function setBookingStatus(id, status) {
  try {
    await api(`/bookings/${id}/status`, { method: 'PATCH', body: { status } });
    toast(`Booking #${id} marked ${status}.`, 'ok');
    invalidateBookings();
    closeDrawer();
    reRenderCurrentView();
  } catch (err) { toast(err.message, 'err'); }
}
async function assignStaff(bookingId) {
  const staff_id = Number(document.getElementById('assign-staff').value);
  const job_type = document.getElementById('assign-job-type').value;
  const pay_amount = Number(document.getElementById('assign-pay').value) || null;
  try {
    await api('/staff/assign', { method: 'POST', body: { booking_id: bookingId, staff_id, pay_amount, job_type } });
    toast('Staff assigned.', 'ok');
    openBookingDrawer(bookingId);
  } catch (err) { toast(err.message, 'err'); }
}
async function markIdCollateral(bookingId, returned) {
  const body = returned ? { id_returned: true } : { id_held: document.getElementById('id-held-input').value || 'ID' };
  try {
    await api(`/bookings/${bookingId}/id-collateral`, { method: 'PATCH', body });
    toast('Updated.', 'ok');
    openBookingDrawer(bookingId);
  } catch (err) { toast(err.message, 'err'); }
}
async function closeDamageWindow(bookingId) {
  if (!confirm('Close the damage-report window for this booking now? This marks it settled - no further damage report will be expected.')) return;
  try {
    await api(`/bookings/${bookingId}/close-damage-window`, { method: 'PATCH' });
    toast('Damage-report window closed.', 'ok');
    invalidateBookings();
    openBookingDrawer(bookingId);
  } catch (err) { toast(err.message, 'err'); }
}
async function logDamage(bookingId) {
  const description = document.getElementById('damage-desc').value;
  const charge_amount = Number(document.getElementById('damage-charge').value) || null;
  const waived = document.getElementById('damage-waived')?.checked || false;
  try {
    const report = await api('/damage-reports', { method: 'POST', body: { booking_id: bookingId, description, charge_amount, waived } });
    toast(waived ? 'Damage report logged (charge waived).' : 'Damage report logged.', 'ok');
    document.getElementById('damage-desc').value = '';
    document.getElementById('damage-charge').value = '';
    if (document.getElementById('damage-waived')) document.getElementById('damage-waived').checked = false;
    // Reflect the new report (including its waived state) immediately,
    // without re-fetching/rebuilding the whole drawer.
    const list = document.getElementById('damage-reports-list');
    if (list) {
      const empty = list.querySelector('.empty');
      if (empty) empty.remove();
      list.insertAdjacentHTML('afterbegin', damageReportRow(report));
      wireDamageReportRow(document.querySelector(`#damage-reports-list [data-damage-id="${report.id}"]`));
    }
  } catch (err) { toast(err.message, 'err'); }
}

function damageReportRow(r) {
  return `
    <div class="manifest-line" data-damage-id="${r.id}">
      <span class="label">${esc(r.description || '(no description)')}${r.charge_amount ? ` - ${money(r.charge_amount)}` : ''}</span>
      <span class="figure">
        ${r.waived ? badge('Waived', 'risk-none') : badge('Charged', 'risk-watch')}
        ${!r.waived && r.charge_amount ? `<button class="btn small waive-damage-btn" data-id="${r.id}">Waive</button>` : ''}
      </span>
    </div>`;
}
function wireDamageReportRow(el) {
  el?.querySelector('.waive-damage-btn')?.addEventListener('click', async (e) => {
    const id = e.target.dataset.id;
    try {
      const updated = await api(`/damage-reports/${id}/waive`, { method: 'PATCH', body: { waived: true } });
      toast('Charge waived.', 'ok');
      el.outerHTML = damageReportRow(updated);
      wireDamageReportRow(document.querySelector(`#damage-reports-list [data-damage-id="${id}"]`));
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ============================================================
// INVENTORY
// ============================================================

async function viewInventory(root, params = {}) {
  const activeTab = params.tab || 'types';
  root.innerHTML = `
    <div class="tabs" id="inv-tabs">
      <button class="tab ${activeTab === 'types' ? 'active' : ''}" data-tab="types">Item Types</button>
      <button class="tab ${activeTab === 'batches' ? 'active' : ''}" data-tab="batches">Batches</button>
      <button class="tab ${activeTab === 'units' ? 'active' : ''}" data-tab="units">Units</button>
    </div>
    <div id="inv-body"><div class="empty">Loading…</div></div>
  `;
  root.querySelectorAll('#inv-tabs .tab').forEach((btn) =>
    btn.addEventListener('click', () => { navigate('inventory', { tab: btn.dataset.tab }); })
  );
  const body = document.getElementById('inv-body');
  if (activeTab === 'types') await renderItemTypes(body);
  else if (activeTab === 'batches') await renderBatches(body);
  else await renderUnits(body);
}

async function renderItemTypes(root) {
  const types = await getItemTypes();
  root.innerHTML = `
    <div class="panel">
      <h3>Item types &amp; pricing</h3>
      <p class="hint">Every rate and cost here is editable any time - changes apply to future bookings immediately. Disabling a type hides it from the customer catalog and blocks new bookings against it, without touching existing inventory or booking history. A photo here is what customers see in the ordering catalog - add one so items are easy to recognize, like a kiosk menu.</p>
      ${table(['Photo', 'Name', 'Rate / event', 'Unit cost', 'Status', ''], types, (it) => `
        <tr data-id="${it.id}">
          <td>
            ${it.image_url ? `<img src="${esc(it.image_url)}" alt="${esc(it.name)}" style="width:56px;height:56px;object-fit:cover;border-radius:8px;" />` : '<span class="hint">No photo</span>'}
            <div style="margin-top:6px;"><input type="file" class="edit-photo" accept="image/png,image/jpeg,image/webp" style="max-width:150px;font-size:11px;" /></div>
          </td>
          <td>${esc(it.name)}</td>
          <td><input type="number" class="edit-rate" value="${it.base_rental_rate ?? ''}" style="width:100px;" /></td>
          <td><input type="number" class="edit-cost" value="${it.unit_cost ?? ''}" style="width:100px;" /></td>
          <td>${it.is_active ? badge('Available', 'risk-none') : badge('Disabled', 'risk-blocked')}</td>
          <td>
            <button class="btn small save-type-btn">Save</button>
            <button class="btn small upload-photo-btn">Upload photo</button>
            <button class="btn small toggle-active-btn">${it.is_active ? 'Disable' : 'Enable'}</button>
          </td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Add item type</h3>
      <div class="inline-form">
        <div><label>Name</label><input type="text" id="new-type-name" placeholder="e.g. Tiffany Chair" /></div>
        <div><label>Rate / event ₱</label><input type="number" id="new-type-rate" /></div>
        <div><label>Unit cost ₱</label><input type="number" id="new-type-cost" /></div>
        <button class="btn primary" id="add-type-btn">Add</button>
      </div>
    </div>
  `;
  root.querySelectorAll('.save-type-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const id = tr.dataset.id;
      const base_rental_rate = Number(tr.querySelector('.edit-rate').value) || null;
      const unit_cost = Number(tr.querySelector('.edit-cost').value) || null;
      try {
        await api(`/inventory/item-types/${id}`, { method: 'PATCH', body: { base_rental_rate, unit_cost } });
        state.cache.itemTypes = null;
        toast('Rate/cost updated.', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  root.querySelectorAll('.upload-photo-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const id = tr.dataset.id;
      const fileInput = tr.querySelector('.edit-photo');
      const file = fileInput.files[0];
      if (!file) { toast('Choose a photo file first.', 'err'); return; }
      const formData = new FormData();
      formData.append('image', file);
      try {
        // Bypass the shared api() helper - it always JSON-stringifies the
        // body, which can't carry a file (same approach as the payment QR
        // uploader above).
        const res = await fetch(`/inventory/item-types/${id}/photo`, {
          method: 'POST',
          headers: { ...authHeaders() },
          body: formData,
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || 'Upload failed');
        }
        state.cache.itemTypes = null;
        toast('Photo uploaded.', 'ok');
        renderItemTypes(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  root.querySelectorAll('.toggle-active-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const id = tr.dataset.id;
      const currentlyActive = btn.textContent.trim() === 'Disable';
      try {
        await api(`/inventory/item-types/${id}`, { method: 'PATCH', body: { is_active: !currentlyActive } });
        state.cache.itemTypes = null;
        toast(currentlyActive ? 'Item type disabled.' : 'Item type enabled.', 'ok');
        renderItemTypes(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  guardedClick('add-type-btn', async () => {
    const name = document.getElementById('new-type-name').value;
    const base_rental_rate = Number(document.getElementById('new-type-rate').value);
    const unit_cost = Number(document.getElementById('new-type-cost').value) || null;
    if (!name || !base_rental_rate) return toast('Name and rate are required.', 'err');
    try {
      await api('/inventory/item-types', { method: 'POST', body: { name, base_rental_rate, unit_cost } });
      state.cache.itemTypes = null;
      toast('Item type added.', 'ok');
      renderItemTypes(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderBatches(root) {
  const [batches, owners, types] = await Promise.all([api('/inventory/batches'), getOwners(), getItemTypes()]);
  const threshold = (await api('/settings/business').catch(() => ({}))).maintenance_alert_threshold_uses || 50;
  root.innerHTML = `
    <div class="panel">
      <h3>Inventory batches</h3>
      ${table(['Owner', 'Item type', 'Qty', 'Cost/unit', 'Purchased', 'Uses since maintenance', ''], batches, (b) => {
        const flagged = !!b.maintenance_alert_sent_at;
        return `
        <tr class="no-hover" data-batch-id="${b.id}">
          <td>${esc(b.owner_name)}</td><td>${esc(b.item_type_name)}</td><td>${b.quantity}</td>
          <td class="money">${money(b.cost_per_unit)}</td><td>${fmtDate(b.purchase_date)}</td>
          <td>${b.uses_since_maintenance ?? 0} / ${threshold} ${flagged ? badge('needs attention', 'risk-blocked') : ''}</td>
          <td>${flagged ? `<button class="btn small reset-maintenance-btn">Mark done</button>` : ''}</td>
        </tr>`;
      })}
    </div>
    <div class="panel">
      <h3>Add a new batch</h3>
      <p class="hint">Auto-generates individually trackable units for this batch.</p>
      <div class="inline-form">
        <div><label>Owner</label><select id="batch-owner">${owners.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select></div>
        <div><label>Item type</label><select id="batch-type">${types.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></div>
        <div><label>Quantity</label><input type="number" id="batch-qty" min="1" /></div>
        <div><label>Cost/unit ₱</label><input type="number" id="batch-cost" /></div>
        <div><label>Purchase date</label><input type="date" id="batch-date" value="${todayISO()}" /></div>
        <button class="btn primary" id="add-batch-btn">Add batch</button>
      </div>
    </div>
  `;
  document.querySelectorAll('.reset-maintenance-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/inventory/batches/${tr.dataset.batchId}/reset-maintenance`, { method: 'PATCH' });
        toast('Maintenance counter reset.', 'ok');
        renderBatches(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  guardedClick('add-batch-btn', async () => {
    try {
      await api('/inventory/batches', {
        method: 'POST',
        body: {
          owner_id: Number(document.getElementById('batch-owner').value),
          item_type_id: Number(document.getElementById('batch-type').value),
          quantity: Number(document.getElementById('batch-qty').value),
          cost_per_unit: Number(document.getElementById('batch-cost').value) || null,
          purchase_date: document.getElementById('batch-date').value,
        },
      });
      toast('Batch added.', 'ok');
      renderBatches(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderUnits(root) {
  // 'needs_cleaning' covers a unit returned dirty but not damaged - it
  // shouldn't go back to 'available' until cleaned, but doesn't belong in
  // 'maintenance' (structural repair) or 'damaged' (needs a damage report).
  const statusOptions = ['available', 'rented', 'needs_cleaning', 'maintenance', 'damaged', 'retired'];
  root.innerHTML = `
    <div class="panel">
      <div class="inline-form" style="margin-bottom:14px;">
        <div><label>Filter by status</label>
          <select id="unit-status-filter"><option value="">All</option>${statusOptions.map((s) => `<option value="${s}">${s}</option>`).join('')}</select>
        </div>
      </div>
      <div id="units-table"><div class="empty">Loading…</div></div>
    </div>
  `;
  async function load() {
    const status = document.getElementById('unit-status-filter').value;
    const units = await api(`/inventory/units${status ? `?status=${status}` : ''}`);
    document.getElementById('units-table').innerHTML = table(
      ['Unit code', 'Item type', 'Status', '', ''],
      units,
      (u) => `<tr class="no-hover" data-id="${u.id}">
        <td><span class="unit-code">${esc(u.unit_code)}</span></td>
        <td>${esc(u.item_type_name)}</td>
        <td>${badge(u.status, u.status === 'available' ? 'risk-none' : u.status === 'rented' ? 'status-ongoing' : 'risk-blocked')}</td>
        <td><select class="unit-status-select">${statusOptions.map((s) => `<option value="${s}" ${s === u.status ? 'selected' : ''}>${s}</option>`).join('')}</select></td>
        <td><a class="jump" data-unit-history="${u.id}" data-unit-code="${esc(u.unit_code)}">history</a> · <a class="jump" data-unit-qr="${u.id}" data-unit-code="${esc(u.unit_code)}">label</a></td>
      </tr>`
    );
    document.querySelectorAll('.unit-status-select').forEach((sel) => {
      const tr = sel.closest('tr');
      sel.addEventListener('change', async () => {
        const notes = ['needs_cleaning', 'maintenance', 'damaged', 'retired'].includes(sel.value)
          ? prompt(`Optional note for marking ${tr.querySelector('.unit-code').textContent} as "${sel.value}":`) || null
          : null;
        try {
          await api(`/inventory/units/${tr.dataset.id}`, { method: 'PATCH', body: { status: sel.value, notes } });
          toast('Unit status updated.', 'ok');
        } catch (err) { toast(err.message, 'err'); }
      });
    });
    document.querySelectorAll('[data-unit-history]').forEach((el) =>
      el.addEventListener('click', (e) => { e.preventDefault(); openUnitHistory(el.dataset.unitHistory, el.dataset.unitCode); })
    );
    document.querySelectorAll('[data-unit-qr]').forEach((el) =>
      el.addEventListener('click', (e) => { e.preventDefault(); openUnitLabel(el.dataset.unitCode); })
    );
  }
  document.getElementById('unit-status-filter').addEventListener('change', load);
  load();
}

async function openUnitHistory(unitId, unitCode) {
  openDrawer(`<h2>History - ${esc(unitCode)}</h2><div id="unit-history-body"><div class="empty">Loading…</div></div>`);
  try {
    const history = await api(`/inventory/units/${unitId}/history`);
    document.getElementById('unit-history-body').innerHTML = history.length
      ? history.map((h) => `
          <div class="manifest-line" style="flex-direction:column; align-items:flex-start;">
            <span class="label">${esc(h.old_status || '(new)')} → <strong>${esc(h.new_status)}</strong></span>
            <span class="hint">${fmtDate(h.changed_at)} · ${esc(h.changed_by_email || 'unknown')}${h.notes ? ` - ${esc(h.notes)}` : ''}</span>
          </div>`).join('')
      : `<div class="empty">No status changes recorded yet.</div>`;
  } catch (err) {
    document.getElementById('unit-history-body').innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

// Printable QR label for a unit - scan the code with any cheap USB/Bluetooth
// barcode-scanner "keyboard wedge" (types the code + Enter, no camera/app
// needed) to quickly find a unit by code at pickup/return.
function openUnitLabel(unitCode) {
  openDrawer(`
    <h2>Printable label</h2>
    <div class="panel" style="text-align:center;">
      <div id="unit-qr-canvas" style="display:inline-block; margin:12px 0;"></div>
      <div style="font-family:monospace; font-size:18px; font-weight:bold;">${esc(unitCode)}</div>
      <div class="action-row" style="justify-content:center; margin-top:16px;">
        <button class="btn primary" id="print-label-btn">Print label</button>
      </div>
    </div>
  `);
  const qr = window.qrcode(0, 'M');
  qr.addData(unitCode);
  qr.make();
  document.getElementById('unit-qr-canvas').innerHTML = qr.createSvgTag(4, 8);
  document.getElementById('print-label-btn').addEventListener('click', () => {
    const w = window.open('', '_blank');
    w.document.write(`<html><head><title>${esc(unitCode)}</title></head><body style="text-align:center; font-family:sans-serif;">${document.getElementById('unit-qr-canvas').innerHTML}<div style="font-family:monospace; font-size:20px; font-weight:bold; margin-top:8px;">${esc(unitCode)}</div></body></html>`);
    w.document.close();
    w.print();
  });
}

// ============================================================
// CUSTOMERS
// ============================================================

async function viewCustomers(root, params = {}) {
  const activeTab = params.tab || '';
  root.innerHTML = `
    <div class="tabs" id="cust-tabs">
      <button class="tab ${activeTab === '' ? 'active' : ''}" data-tab="">All</button>
      <button class="tab ${activeTab === 'watch' ? 'active' : ''}" data-tab="watch">Watch</button>
      <button class="tab ${activeTab === 'blocked' ? 'active' : ''}" data-tab="blocked">Blocked</button>
    </div>
    <div id="cust-table"><div class="empty">Loading…</div></div>
  `;
  async function load(tab) {
    const rows = await api(`/customers${tab ? `?risk_flag=${tab}` : ''}`);
    document.getElementById('cust-table').innerHTML = table(
      ['Name', 'Contact', 'Address', 'Verified', 'Risk', 'Loyalty'],
      rows,
      (c) => `<tr data-id="${c.id}">
        <td>${esc(c.username || c.name)}</td><td>${esc(c.contact_number || '-')}</td>
        <td>${esc(c.address || '-')}</td>
        <td>${c.email_verified ? '<span class="verified-badge">✓ Verified</span>' : '<span class="muted">Not verified</span>'}</td>
        <td>${riskBadge(c.risk_flag)}</td><td class="mono">${c.loyalty_count}</td>
      </tr>`
    );
    document.querySelectorAll('#cust-table tr[data-id]').forEach((tr) =>
      tr.addEventListener('click', () => openCustomerDrawer(Number(tr.dataset.id)))
    );
  }
  root.querySelectorAll('#cust-tabs .tab').forEach((btn) =>
    btn.addEventListener('click', () => {
      root.querySelectorAll('#cust-tabs .tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      load(btn.dataset.tab);
    })
  );
  load(activeTab);
}

async function openCustomerDrawer(id) {
  openDrawer(`<div class="empty">Loading…</div>`);
  const [customer, bookings] = await Promise.all([api(`/customers/${id}`), getAllBookings()]);
  const history = bookings.filter((b) => b.customer_id === id);

  openDrawer(`
    <h2>${esc(customer.name)}${customer.email_verified ? ' <span class="verified-badge">✓ Verified</span>' : ''}</h2>
    <div class="sub">Customer #${customer.id}${customer.username ? ` · @${esc(customer.username)}` : ''}</div>
    <div class="kv">
      <span class="k">Contact</span><span class="v">${esc(customer.contact_number || '-')}</span>
      <span class="k">Email</span><span class="v">${esc(customer.email || '-')} ${customer.email_verified ? '<span class="verified-badge">✓ Verified</span>' : '<span class="muted">(not verified)</span>'}</span>
      <span class="k">Address</span><span class="v">${esc(customer.address || '-')}</span>
      <span class="k">Loyalty count</span><span class="v">${customer.loyalty_count}</span>
    </div>
    <hr class="divider" />
    <h3 style="font-size:14px;">Risk flag &amp; internal notes</h3>
    <p class="hint">Never shown to the customer.</p>
    <label>Risk flag</label>
    <select id="risk-flag-select">
      <option value="none" ${customer.risk_flag === 'none' ? 'selected' : ''}>None</option>
      <option value="watch" ${customer.risk_flag === 'watch' ? 'selected' : ''}>Watch</option>
      <option value="blocked" ${customer.risk_flag === 'blocked' ? 'selected' : ''}>Blocked</option>
    </select>
    <label>Internal notes</label>
    <textarea id="internal-notes">${esc(customer.internal_notes || '')}</textarea>
    <div class="action-row"><button class="btn primary" id="save-customer-btn">Save</button></div>
    <hr class="divider" />
    <h3 style="font-size:14px;">Booking history</h3>
    ${history.length ? history.map((b) => `
      <div class="manifest-line" style="cursor:pointer;" data-open-booking="${b.id}">
        <span class="label">#${b.id} · ${fmtDate(b.event_date)}</span>
        ${statusBadge(b.status)}
      </div>`).join('') : `<div class="empty">No bookings yet.</div>`}
  `);

  guardedClick('save-customer-btn', async () => {
    try {
      await api(`/customers/${id}`, {
        method: 'PATCH',
        body: { risk_flag: document.getElementById('risk-flag-select').value, internal_notes: document.getElementById('internal-notes').value },
      });
      toast('Customer updated.', 'ok');
      closeDrawer();
      reRenderCurrentView();
    } catch (err) { toast(err.message, 'err'); }
  });
  drawerEl.querySelectorAll('[data-open-booking]').forEach((el) =>
    el.addEventListener('click', () => openBookingDrawer(Number(el.dataset.openBooking)))
  );
}

// ============================================================
// STAFF
// ============================================================

async function viewStaff(root) {
  const staff = await getStaffList();
  root.innerHTML = `
    <div class="panel">
      <h3>Delivery &amp; setup staff</h3>
      ${table(['Name', 'Contact', 'Rate/job', ''], staff, (s) => `
        <tr data-id="${s.id}">
          <td>${esc(s.name)}</td><td>${esc(s.contact_number || '-')}</td>
          <td><input type="number" class="edit-rate" value="${s.rate_per_job ?? ''}" style="width:100px;" /></td>
          <td><button class="btn small save-staff-btn">Save</button> <button class="btn small view-schedule-btn">Schedule</button></td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Add staff member</h3>
      <div class="inline-form">
        <div><label>Name</label><input type="text" id="new-staff-name" /></div>
        <div><label>Contact</label><input type="text" id="new-staff-contact" /></div>
        <div><label>Rate/job ₱</label><input type="number" id="new-staff-rate" /></div>
        <button class="btn primary" id="add-staff-btn">Add</button>
      </div>
    </div>
  `;
  root.querySelectorAll('.save-staff-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/staff/${tr.dataset.id}`, { method: 'PATCH', body: { rate_per_job: Number(tr.querySelector('.edit-rate').value) || null } });
        state.cache.staff = null;
        toast('Rate updated.', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  root.querySelectorAll('.view-schedule-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', () => openStaffDrawer(Number(tr.dataset.id)));
  });
  guardedClick('add-staff-btn', async () => {
    const name = document.getElementById('new-staff-name').value;
    if (!name) return toast('Name is required.', 'err');
    try {
      await api('/staff', { method: 'POST', body: {
        name, contact_number: document.getElementById('new-staff-contact').value || null,
        rate_per_job: Number(document.getElementById('new-staff-rate').value) || null,
      }});
      state.cache.staff = null;
      toast('Staff member added.', 'ok');
      viewStaff(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function openStaffDrawer(id) {
  openDrawer(`<div class="empty">Loading…</div>`);
  const [schedule, payouts] = await Promise.all([
    api(`/staff/${id}/schedule`), api(`/staff/${id}/payouts`),
  ]);
  const pendingTotal = payouts.filter((p) => p.job_status !== 'completed').reduce((s, p) => s + Number(p.pay_amount || 0), 0);
  openDrawer(`
    <h2>Staff #${id} - schedule &amp; payouts</h2>
    <h3 style="font-size:14px;">Upcoming schedule</h3>
    ${schedule.length ? schedule.map((s) => `
      <div class="manifest-line">
        <span class="label">${fmtDate(s.event_date)} · ${esc(s.customer_name)} · ${esc(s.job_type)}</span>
        ${badge(s.job_status.replace('_', ' '), 'status-confirmed')}
      </div>`).join('') : `<div class="empty">No jobs scheduled.</div>`}
    <hr class="divider" />
    <h3 style="font-size:14px;">Payouts</h3>
    <div class="kv"><span class="k">Outstanding</span><span class="v money">${money(pendingTotal)}</span></div>
    ${payouts.length ? payouts.map((p) => `
      <div class="manifest-line">
        <span class="label">${fmtDate(p.event_date)} · ${esc(p.job_type)}</span>
        <span class="figure">${money(p.pay_amount)}</span>
      </div>`).join('') : `<div class="empty">No payout history.</div>`}
  `);
}

// ============================================================
// EARNINGS
// ============================================================

async function viewEarnings(root) {
  const owners = await getOwners();
  root.innerHTML = `
    <div class="panel">
      <h3>Owners &amp; investment %</h3>
      <p class="hint">Each active owner's share of the profit pool, in proportion to how much capital they invested. Active owners' investment % should sum to 100% - if they don't, a warning banner shows below. The managing admin also collects the management fee (set under Business Settings) on top of their own investment share. Removing an owner (toggle off) keeps their past earnings history intact but excludes them from every booking split from that point on - add a new owner any time a new shareholder/investor comes in, and the split reshapes automatically on the next completed booking.</p>
      <div id="investment-total-warning"></div>
      ${table(['Owner', 'Status', 'Runs business?', 'Investment %', ''], owners, (o) => `
        <tr data-id="${o.id}" class="${o.is_active === false ? 'row-inactive' : ''}">
          <td>${esc(o.name)}</td>
          <td>${o.is_active === false ? badge('Removed', 'status-rejected') : badge('Active', 'status-confirmed')}</td>
          <td>${o.runs_business ? 'Yes - collects management fee' : '-'}</td>
          <td><input type="number" class="edit-cut" value="${o.investment_percent}" min="0" max="100" step="0.01" style="width:90px;" ${o.is_active === false ? 'disabled' : ''} /></td>
          <td>
            <button class="btn small save-cut-btn" ${o.is_active === false ? 'disabled' : ''}>Save</button>
            <button class="btn small toggle-owner-btn">${o.is_active === false ? 'Reactivate' : 'Remove'}</button>
          </td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Add a new owner / investor</h3>
      <p class="hint">Adding a new co-owner here changes the split for every booking completed from now on - existing owners keep their same investment % unless you adjust them too, so remember to rebalance everyone's % back to a 100% total.</p>
      <div class="inline-form">
        <div><label>Name</label><input type="text" id="new-owner-name" placeholder="e.g. Sister" /></div>
        <div><label>Investment %</label><input type="number" id="new-owner-pct" min="0" max="100" step="0.01" value="0" /></div>
        <div><label>Contact info</label><input type="text" id="new-owner-contact" placeholder="phone / email (optional)" /></div>
        <button class="btn primary" id="add-owner-btn">Add owner</button>
      </div>
    </div>
    <div class="panel">
      <h3>Per-owner earnings</h3>
      <div class="inline-form" style="margin-bottom:16px;">
        <div><label>Owner</label><select id="earnings-owner">${owners.map((o) => `<option value="${o.id}">${esc(o.name)}${o.is_active === false ? ' (removed)' : ''}</option>`).join('')}</select></div>
        <button class="btn" id="load-earnings-btn">Load</button>
        <button class="btn small" id="export-all-pending-payouts-btn">Export pending payouts</button>
      </div>
      <div id="earnings-body"></div>
    </div>
  `;
  root.querySelectorAll('.save-cut-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/owners/${tr.dataset.id}`, { method: 'PATCH', body: { investment_percent: Number(tr.querySelector('.edit-cut').value) } });
        state.cache.owners = null;
        await refreshInvestmentWarning();
        toast('Investment % updated.', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  root.querySelectorAll('.toggle-owner-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const isCurrentlyActive = !tr.classList.contains('row-inactive');
      const action = isCurrentlyActive ? 'remove' : 'reactivate';
      if (isCurrentlyActive && !confirm(`Remove this owner from future earnings splits? Their past earnings history stays intact - you can reactivate them any time.`)) return;
      try {
        await api(`/owners/${tr.dataset.id}/status`, { method: 'PATCH', body: { is_active: !isCurrentlyActive } });
        state.cache.owners = null;
        toast(isCurrentlyActive ? 'Owner removed from future splits.' : 'Owner reactivated.', 'ok');
        viewEarnings(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  guardedClick('add-owner-btn', async () => {
    const name = document.getElementById('new-owner-name').value.trim();
    if (!name) { toast('Owner name is required.', 'err'); return; }
    try {
      await api('/owners', {
        method: 'POST',
        body: {
          name,
          investment_percent: Number(document.getElementById('new-owner-pct').value) || 0,
          contact_info: document.getElementById('new-owner-contact').value.trim() || null,
        },
      });
      state.cache.owners = null;
      toast(`${name} added as an owner. Every booking completed from now on will include them in the split.`, 'ok');
      viewEarnings(root);
    } catch (err) { toast(err.message, 'err'); }
  });
  async function refreshInvestmentWarning() {
    const freshOwners = await api('/owners');
    const total = freshOwners.filter((o) => o.is_active !== false).reduce((sum, o) => sum + Number(o.investment_percent || 0), 0);
    const warningEl = document.getElementById('investment-total-warning');
    if (warningEl) {
      warningEl.innerHTML = Math.abs(total - 100) > 0.01
        ? `<div class="banner warn">Heads up: all ACTIVE owners' investment % currently sum to ${total.toFixed(2)}%, not 100%. Future bookings will still split proportionally, but fix this to keep payouts matching what you actually agreed.</div>`
        : '';
    }
  }
  refreshInvestmentWarning();
  document.getElementById('load-earnings-btn').addEventListener('click', () => loadOwnerEarnings(Number(document.getElementById('earnings-owner').value)));
  document.getElementById('export-all-pending-payouts-btn')?.addEventListener('click', async () => {
    try {
      await exportPendingOwnerPayoutsCsv();
      toast('Pending payouts exported.', 'ok');
    } catch (err) {
      toast(err.message || 'Could not export pending payouts.', 'error');
    }
  });
  if (owners[0]) loadOwnerEarnings(owners[0].id);
}

function exportOwnerEarningsCsv(ownerId, data) {
  const rows = [['Booking', 'Type', 'Date', 'Order gross', 'Op. cost', 'Mgmt fee', 'Inv. %', 'Inv. share', 'Net', 'Payout status', 'Explanation']].concat(
    (data.transactions || []).map((t) => [
      `#${t.booking_id}`,
      t.entry_type === 'personal_fee_income' ? 'Late/cleaning fee' : 'Investment share',
      t.event_date || '',
      String(t.order_gross ?? ''),
      String(t.operational_cost ?? ''),
      String(t.management_fee_amount ?? ''),
      t.investment_percent_used != null ? String(t.investment_percent_used) : '',
      String(t.investment_share_amount ?? ''),
      String(t.net_amount ?? ''),
      String(t.payout_status || ''),
      String(t.explanation || ''),
    ])
  );
  const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `owner-${ownerId}-earnings.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

async function exportPendingOwnerPayoutsCsv() {
  const owners = await api('/owners');
  const rows = [['Owner', 'Booking', 'Date', 'Entry type', 'Net', 'Payout status', 'Explanation']];

  for (const owner of owners.filter((o) => o.is_active !== false)) {
    const data = await api(`/owners/${owner.id}/earnings`);
    (data.transactions || [])
      .filter((t) => t.payout_status === 'pending')
      .forEach((t) => {
        rows.push([
          owner.name,
          `#${t.booking_id}`,
          t.event_date || '',
          t.entry_type === 'personal_fee_income' ? 'Late/cleaning fee' : 'Investment share',
          String(t.net_amount ?? ''),
          'pending',
          String(t.explanation || ''),
        ]);
      });
  }

  const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'pending-owner-payouts.csv';
  a.click();
  URL.revokeObjectURL(url);
}

async function loadOwnerEarnings(ownerId) {
  const body = document.getElementById('earnings-body');
  body.innerHTML = `<div class="empty">Loading…</div>`;
  const data = await api(`/owners/${ownerId}/earnings`);
  const pendingIds = (data.transactions || []).filter((t) => t.payout_status === 'pending').map((t) => t.id);
  body.innerHTML = `
    <div class="grid-3" style="margin-bottom:16px;">
      <div class="panel" style="margin-bottom:0;"><div class="hint">Total net earned</div><div class="money good" style="font-size:20px;">${money(data.totals.total_net)}</div></div>
      <div class="panel" style="margin-bottom:0;"><div class="hint">- investment share / - personal fee income</div><div style="font-size:16px;">${money(data.totals.total_investment_share)} / ${money(data.totals.total_personal_fee_income)}</div></div>
      <div class="panel" style="margin-bottom:0;"><div class="hint">Pending payout</div><div class="money" style="font-size:20px;">${money(data.totals.pending_payout)}</div></div>
    </div>
    <div class="action-row" style="margin-bottom:12px;">
      <button class="btn small" id="export-owner-earnings-btn">Export CSV</button>
      ${pendingIds.length ? `<button class="btn small good" id="mark-all-payouts-btn">Mark all pending as paid</button>` : ''}
    </div>
    ${table(
      ['Booking', 'Type', 'Date', 'Order gross', 'Op. cost', 'Mgmt fee', 'Inv. %', 'Inv. share', 'Net', 'Payout', 'Explanation'],
      data.transactions,
      (t) => `<tr class="no-hover" data-id="${t.id}">
        <td class="mono">#${t.booking_id}</td>
        <td>${t.entry_type === 'personal_fee_income' ? 'Late/cleaning fee' : 'Investment share'}</td>
        <td>${fmtDate(t.event_date)}</td>
        <td class="money">${money(t.order_gross)}</td><td class="money">${money(t.operational_cost)}</td>
        <td class="money">${Number(t.management_fee_amount) > 0 ? money(t.management_fee_amount) : '-'}</td>
        <td>${t.investment_percent_used != null ? esc(t.investment_percent_used) + '%' : '-'}</td>
        <td class="money">${money(t.investment_share_amount)}</td>
        <td class="money good">${money(t.net_amount)}</td>
        <td>${payoutBadge(t.payout_status)} ${t.payout_status === 'pending' ? `<button class="btn small mark-paid-btn">Mark paid</button>` : ''}</td>
        <td class="hint" style="max-width:280px;">${esc(t.explanation || '')}</td>
      </tr>`
    )}
  `;

  document.getElementById('export-owner-earnings-btn')?.addEventListener('click', () => exportOwnerEarningsCsv(ownerId, data));
  document.getElementById('mark-all-payouts-btn')?.addEventListener('click', async () => {
    try {
      const pending = (data.transactions || []).filter((t) => t.payout_status === 'pending');
      if (!pending.length) return;
      for (const entry of pending) {
        await api(`/owners/earnings/${entry.id}/payout`, { method: 'PATCH' });
      }
      toast(`Marked ${pending.length} payout${pending.length > 1 ? 's' : ''} as paid.`, 'ok');
      loadOwnerEarnings(ownerId);
    } catch (err) { toast(err.message, 'err'); }
  });

  body.querySelectorAll('.mark-paid-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/owners/earnings/${tr.dataset.id}/payout`, { method: 'PATCH' });
        toast('Marked as paid.', 'ok');
        loadOwnerEarnings(ownerId);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// ============================================================
// EXPENSES
// ============================================================

async function viewExpenses(root) {
  root.innerHTML = `
    <div class="panel">
      <h3>Log an expense</h3>
      <div class="inline-form">
        <div><label>Category</label><select id="exp-category">
          <option value="repair">Repair</option><option value="fuel">Fuel</option>
          <option value="staff_pay">Staff pay</option><option value="replacement">Replacement</option>
          <option value="other">Other</option>
        </select></div>
        <div style="flex:2;"><label>Description</label><input type="text" id="exp-desc" /></div>
        <div><label>Amount ₱</label><input type="number" id="exp-amount" /></div>
        <div><label>Date</label><input type="date" id="exp-date" value="${todayISO()}" /></div>
        <button class="btn primary" id="add-expense-btn">Log</button>
      </div>
    </div>
    <div class="panel"><h3>Expense log</h3><div id="expenses-table"><div class="empty">Loading…</div></div></div>
  `;
  async function load() {
    const rows = await api('/settings/expenses');
    document.getElementById('expenses-table').innerHTML = table(
      ['Date', 'Category', 'Description', 'Amount'],
      rows,
      (e) => `<tr class="no-hover">
        <td>${fmtDate(e.expense_date)}</td><td>${esc(e.category)}</td>
        <td>${esc(e.description || '-')}</td><td class="money">${money(e.amount)}</td>
      </tr>`
    );
  }
  guardedClick('add-expense-btn', async () => {
    const amount = Number(document.getElementById('exp-amount').value);
    if (!amount) return toast('Amount is required.', 'err');
    try {
      await api('/settings/expenses', {
        method: 'POST',
        body: {
          category: document.getElementById('exp-category').value,
          description: document.getElementById('exp-desc').value,
          amount, expense_date: document.getElementById('exp-date').value,
        },
      });
      toast('Expense logged.', 'ok');
      document.getElementById('exp-desc').value = '';
      document.getElementById('exp-amount').value = '';
      load();
    } catch (err) { toast(err.message, 'err'); }
  });
  load();
}

// ============================================================
// REPORTS
// ============================================================

async function viewAuditLog(root) {
  root.innerHTML = `
    <div class="panel">
      <h3>Audit log</h3>
      <p class="hint">Every API action and business change is recorded here for review, escalation, and operational accountability.</p>
      <div class="inline-form">
        <div><label>Action</label><input type="text" id="audit-action-filter" placeholder="e.g. PATCH /bookings" /></div>
        <div><label>User id</label><input type="number" id="audit-user-filter" min="1" /></div>
        <div><label>Table</label><input type="text" id="audit-table-filter" placeholder="e.g. bookings" /></div>
        <button class="btn primary" id="audit-refresh-btn">Refresh</button>
        <button class="btn" id="audit-export-btn">Export CSV</button>
      </div>
      <div id="audit-log-body"><div class="empty">Loading…</div></div>
    </div>
  `;

  function renderAuditDetails(details) {
    if (!details) return '-';
    try {
      const parsed = JSON.parse(details);
      const compact = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
      return compact.length > 220 ? `${compact.slice(0, 220)}…` : compact;
    } catch {
      return details.length > 220 ? `${details.slice(0, 220)}…` : details;
    }
  }

  async function loadAudit() {
    const params = new URLSearchParams();
    const action = document.getElementById('audit-action-filter')?.value.trim();
    const userId = document.getElementById('audit-user-filter')?.value.trim();
    const table = document.getElementById('audit-table-filter')?.value.trim();
    if (action) params.set('action', action);
    if (userId) params.set('user_id', userId);
    if (table) params.set('target_table', table);
    params.set('limit', '100');

    const data = await api(`/audit?${params.toString()}`);
    const body = document.getElementById('audit-log-body');
    if (!data.items.length) {
      body.innerHTML = '<div class="empty">No audit entries matched those filters.</div>';
      return;
    }

    body.innerHTML = table(
      ['Time', 'User', 'Action', 'Target', 'Details'],
      data.items,
      (a) => `
        <tr class="no-hover">
          <td>${fmtDate(a.created_at)}</td>
          <td>${esc(a.user_email || `#${a.user_id ?? 'system'}`)}</td>
          <td>${esc(a.action || '-')}</td>
          <td>${esc(a.target_table || '-')}${a.target_id != null ? ` #${a.target_id}` : ''}</td>
          <td>${esc(renderAuditDetails(a.details))}</td>
        </tr>`
    );
  }

  document.getElementById('audit-refresh-btn')?.addEventListener('click', loadAudit);
  document.getElementById('audit-export-btn')?.addEventListener('click', async () => {
    const params = new URLSearchParams();
    const action = document.getElementById('audit-action-filter')?.value.trim();
    const userId = document.getElementById('audit-user-filter')?.value.trim();
    const table = document.getElementById('audit-table-filter')?.value.trim();
    if (action) params.set('action', action);
    if (userId) params.set('user_id', userId);
    if (table) params.set('target_table', table);
    params.set('limit', '500');
    const data = await api(`/audit?${params.toString()}`);
    const rows = [['Time', 'User', 'Action', 'Target', 'Details']].concat(
      data.items.map((a) => [
        a.created_at,
        a.user_email || `#${a.user_id ?? 'system'}`,
        a.action || '',
        `${a.target_table || ''}${a.target_id != null ? ` #${a.target_id}` : ''}`,
        a.details || '',
      ])
    );
    const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'audit-log.csv';
    a.click();
    URL.revokeObjectURL(url);
  });

  await loadAudit();
}

async function viewReports(root) {
  root.innerHTML = `<div class="empty">Pulling reports…</div>`;
  const [byOwner, mostRented, busiest, retention, expenseVsProfit, winBack, profitByEvent, utilization] = await Promise.all([
    api('/reports/revenue-by-owner'), api('/reports/most-rented-items'),
    api('/reports/busiest-months'), api('/reports/customer-retention'),
    api('/reports/expense-vs-profit'), api('/reports/win-back?months=3'),
    api('/reports/profit-by-event?limit=25'), api('/reports/item-utilization'),
  ]);

  const maxOwnerNet = Math.max(1, ...byOwner.map((o) => Number(o.net || 0)));
  const maxItemQty = Math.max(1, ...mostRented.map((i) => Number(i.total_quantity_rented || 0)));

  root.innerHTML = `
    <div class="grid-2">
      <div class="panel">
        <h3>Revenue by owner</h3>
        ${byOwner.map((o) => `
          <div class="bar-row">
            <div class="bar-label">${esc(o.owner_name)}</div>
            <div class="bar-track"><div class="bar-fill" style="width:${(Number(o.net) / maxOwnerNet) * 100}%"></div></div>
            <div class="bar-value">${money(o.net)}</div>
          </div>`).join('') || `<div class="empty">No completed bookings yet.</div>`}
      </div>
      <div class="panel">
        <h3>Most-rented items</h3>
        ${mostRented.map((i) => `
          <div class="bar-row">
            <div class="bar-label">${esc(i.item_type)}</div>
            <div class="bar-track"><div class="bar-fill" style="width:${(Number(i.total_quantity_rented) / maxItemQty) * 100}%"></div></div>
            <div class="bar-value">${i.total_quantity_rented}×</div>
          </div>`).join('') || `<div class="empty">No completed bookings yet.</div>`}
      </div>
    </div>
    <div class="grid-2">
      <div class="panel">
        <h3>Busiest months</h3>
        ${table(['Month', 'Bookings', 'Revenue'], busiest, (m) => `
          <tr class="no-hover"><td>${esc(m.month)}</td><td>${m.bookings_count}</td><td class="money">${money(m.total_revenue)}</td></tr>`)}
      </div>
      <div class="panel">
        <h3>Customer retention</h3>
        <div class="kv">
          <span class="k">One-time customers</span><span class="v">${retention.one_time_customers ?? 0}</span>
          <span class="k">Repeat customers</span><span class="v">${retention.repeat_customers ?? 0}</span>
          <span class="k">Avg. completed bookings</span><span class="v">${retention.avg_completed_bookings ?? '-'}</span>
        </div>
      </div>
    </div>
    <div class="panel">
      <h3>Expense vs. profit (all time)</h3>
      <div class="kv">
        <span class="k">Total revenue</span><span class="v money good">${money(expenseVsProfit.total_revenue)}</span>
        <span class="k">Total expenses</span><span class="v money bad">${money(expenseVsProfit.total_expenses)}</span>
        <span class="k">Net profit</span><span class="v money ${expenseVsProfit.net_profit >= 0 ? 'good' : 'bad'}">${money(expenseVsProfit.net_profit)}</span>
      </div>
    </div>
    <div class="panel">
      <h3>Item utilization (last ${utilization.period_days} days)</h3>
      <p class="hint">Booked unit-days ÷ (units owned × days in range) - a type sitting near 100% could use another batch; one sitting near 0% is dead capital. Uses the same days_rented/quantity data as billing, nothing recomputed.</p>
      ${table(['Item', 'Units owned', 'Bookings', 'Utilization'], utilization.items, (i) => `
        <tr class="no-hover">
          <td>${esc(i.name)}</td>
          <td>${i.units_owned}</td>
          <td>${i.booking_count}</td>
          <td>
            ${i.utilization_percent != null ? `
            <div class="bar-row" style="margin:0;">
              <div class="bar-track" style="flex:1;"><div class="bar-fill" style="width:${Math.min(100, i.utilization_percent)}%; ${i.utilization_percent >= 70 ? 'background:var(--green-deep,#2f6b3a);' : i.utilization_percent <= 15 ? 'background:#b91c1c;' : ''}"></div></div>
              <div class="bar-value" style="min-width:48px;">${i.utilization_percent}%</div>
            </div>` : '<span class="hint">No units owned</span>'}
          </td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Profit per event</h3>
      <p class="hint">Revenue minus that job's operational cost (delivery/labor/fuel/maintenance/travel) for each completed booking - the shared profit pool before the management fee / investment split. Sorted worst-margin-first so jobs worth a second look surface at the top.</p>
      ${table(['Event date', 'Customer', 'Revenue', 'Cost', 'Profit', 'Margin'], profitByEvent, (p) => `
        <tr class="no-hover">
          <td>${fmtDate(p.event_date)}</td>
          <td>${esc(p.customer_name)}</td>
          <td class="money">${money(p.revenue)}</td>
          <td class="money">${money(p.operational_cost)}</td>
          <td class="money ${Number(p.profit) >= 0 ? 'good' : 'bad'}">${money(p.profit)}</td>
          <td>${p.margin_percent != null ? p.margin_percent + '%' : '-'}</td>
        </tr>`)}
    </div>
    <div class="panel">
      <div class="action-row" style="justify-content:space-between; align-items:center;">
        <h3 style="margin:0;">Win-back list</h3>
        <div><label style="font-size:12.5px; margin-right:6px;">No booking in</label>
          <select id="winback-months">
            <option value="1">1 month</option>
            <option value="3" selected>3 months</option>
            <option value="6">6 months</option>
            <option value="12">12 months</option>
          </select>
        </div>
      </div>
      <p class="hint">Past customers who haven't come back in a while - worth a "we miss you" message.</p>
      <div id="winback-table">
        ${table(['Customer', 'Contact', 'Last booking', 'Total bookings', ''], winBack.customers, (c) => `
          <tr class="no-hover">
            <td>${esc(c.name)}</td>
            <td>${esc(c.contact_number || c.email || '-')}</td>
            <td>${fmtDate(c.last_booking_date)}</td>
            <td>${c.total_bookings}</td>
            <td>${c.contact_number ? `<a class="btn small" href="sms:${esc(c.contact_number)}">Text</a>` : (c.email ? `<a class="btn small" href="mailto:${esc(c.email)}">Email</a>` : '')}</td>
          </tr>`)}
      </div>
    </div>
  `;

  document.getElementById('winback-months')?.addEventListener('change', async (e) => {
    const months = e.target.value;
    document.getElementById('winback-table').innerHTML = `<div class="empty">Loading…</div>`;
    const refreshed = await api(`/reports/win-back?months=${months}`);
    document.getElementById('winback-table').innerHTML = table(
      ['Customer', 'Contact', 'Last booking', 'Total bookings', ''],
      refreshed.customers,
      (c) => `
        <tr class="no-hover">
          <td>${esc(c.name)}</td>
          <td>${esc(c.contact_number || c.email || '-')}</td>
          <td>${fmtDate(c.last_booking_date)}</td>
          <td>${c.total_bookings}</td>
          <td>${c.contact_number ? `<a class="btn small" href="sms:${esc(c.contact_number)}">Text</a>` : (c.email ? `<a class="btn small" href="mailto:${esc(c.email)}">Email</a>` : '')}</td>
        </tr>`
    );
  });
}

async function viewGovernance(root) {
  root.innerHTML = `<div class="empty">Loading governance overview…</div>`;
  const [users, audit, summary, bookings] = await Promise.all([
    api('/auth/users'),
    api('/audit?limit=8'),
    api('/reports/summary?period=monthly').catch(() => ({ buckets: [] })),
    api('/bookings').catch(() => []),
  ]);

  const activeAdmins = users.filter((u) => u.is_active && ['admin', 'superadmin'].includes(u.role)).length;
  const disabledUsers = users.filter((u) => !u.is_active).length;
  const latestAudit = audit.items || [];
  const summaryBuckets = summary.buckets || [];
  const totalRevenue = summaryBuckets.reduce((sum, b) => sum + Number(b.revenue || 0), 0);
  const paymentProofsPending = bookings.filter((b) => b.payment_status === 'pending_verification');
  const refundsPending = bookings.filter((b) => b.payment_status === 'refund_pending');
  const pendingPayoutValue = bookings.reduce((sum, b) => {
    const amount = Number(b.deposit_paid || 0);
    return b.payment_status === 'refund_pending' ? sum + amount : sum;
  }, 0);

  root.innerHTML = `
    <div class="grid-2">
      <div class="panel">
        <h3>Account governance</h3>
        <div class="kv">
          <span class="k">Active admins</span><span class="v">${activeAdmins}</span>
          <span class="k">Disabled logins</span><span class="v">${disabledUsers}</span>
          <span class="k">Total accounts</span><span class="v">${users.length}</span>
          <span class="k">Access level</span><span class="v">${state.user?.role === 'superadmin' ? badge('Superadmin', 'status-confirmed') : badge('Admin', 'status-confirmed')}</span>
        </div>
      </div>
      <div class="panel">
        <h3>Recent operational risk</h3>
        <div class="kv">
          <span class="k">Audit entries</span><span class="v">${latestAudit.length}</span>
          <span class="k">Last 12 mo revenue</span><span class="v money">${money(totalRevenue)}</span>
          <span class="k">Review status</span><span class="v">${latestAudit.some((x) => /refund|payout|payment/i.test(x.action || '')) ? badge('Active monitoring', 'risk-watch') : badge('Stable', 'risk-none')}</span>
        </div>
      </div>
    </div>

    <div class="grid-2">
      <div class="panel">
        <h3>Financial oversight</h3>
        <div class="kv">
          <span class="k">Payment proofs pending</span><span class="v">${paymentProofsPending.length}</span>
          <span class="k">Refunds pending</span><span class="v">${refundsPending.length}</span>
          <span class="k">Refund exposure</span><span class="v money">${money(pendingPayoutValue)}</span>
          <span class="k">Owner payout watch</span><span class="v">${pendingPayoutValue > 0 ? badge('Needs review', 'risk-watch') : badge('Clear', 'risk-none')}</span>
        </div>
      </div>
      <div class="panel">
        <h3>Quick actions</h3>
        <div class="action-row" style="flex-direction:column; align-items:flex-start;">
          <button class="btn primary" id="governance-audit-export-btn">Export audit CSV</button>
          <button class="btn" id="governance-export-payouts-btn">Export pending payouts CSV</button>
          <button class="btn" id="governance-open-accounts-btn">Open accounts</button>
          <button class="btn" id="governance-open-earnings-btn">Open owner payouts</button>
        </div>
      </div>
    </div>

    <div class="panel">
      <h3>Recent audit trail</h3>
      ${latestAudit.length ? table(
        ['Time', 'User', 'Action', 'Target'],
        latestAudit,
        (a) => `
          <tr class="no-hover">
            <td>${fmtDate(a.created_at)}</td>
            <td>${esc(a.user_email || `#${a.user_id ?? 'system'}`)}</td>
            <td>${esc(a.action || '-')}</td>
            <td>${esc(a.target_table || '-')}${a.target_id != null ? ` #${a.target_id}` : ''}</td>
          </tr>`
      ) : '<div class="empty">No activity yet.</div>'}
    </div>
  `;

  document.getElementById('governance-open-accounts-btn')?.addEventListener('click', () => navigate('accounts'));
  document.getElementById('governance-open-earnings-btn')?.addEventListener('click', () => navigate('earnings'));
  document.getElementById('governance-export-payouts-btn')?.addEventListener('click', async () => {
    try {
      await exportPendingOwnerPayoutsCsv();
      toast('Pending payouts exported.', 'ok');
    } catch (err) {
      toast(err.message || 'Could not export pending payouts.', 'error');
    }
  });
  document.getElementById('governance-audit-export-btn')?.addEventListener('click', async () => {
    const data = await api('/audit?limit=500');
    const rows = [['Time', 'User', 'Action', 'Target', 'Details']].concat(
      (data.items || []).map((a) => [a.created_at, a.user_email || `#${a.user_id ?? 'system'}`, a.action || '', `${a.target_table || ''}${a.target_id != null ? ` #${a.target_id}` : ''}`, a.details || ''])
    );
    const csv = rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'governance-audit.csv';
    a.click();
    URL.revokeObjectURL(url);
  });
}

// ============================================================
// WAITLIST ("notify me if this frees up")
// ============================================================

async function viewWaitlist(root) {
  root.innerHTML = `
    <div class="tabs" id="waitlist-tabs">
      <button class="tab active" data-status="pending">Pending</button>
      <button class="tab" data-status="notified">Notified</button>
      <button class="tab" data-status="cancelled">Cancelled</button>
      <button class="tab" data-status="">All</button>
    </div>
    <div class="panel">
      <p class="hint">Customers waiting for more stock to free up on a given date. Checked automatically every 15 minutes against live availability - no need to notify anyone by hand.</p>
      <div id="waitlist-table"><div class="empty">Loading…</div></div>
    </div>
  `;
  async function load(status) {
    const entries = await api(`/waitlist${status ? `?status=${status}` : ''}`);
    document.getElementById('waitlist-table').innerHTML = table(
      ['Customer', 'Item', 'Event date', 'Qty wanted', 'Status', 'Joined'],
      entries,
      (w) => `
        <tr class="no-hover">
          <td>${esc(w.customer_name)}</td>
          <td>${esc(w.item_type_name)}</td>
          <td>${fmtDate(w.event_date)}</td>
          <td>${w.quantity}</td>
          <td>${badge(w.status, w.status === 'pending' ? 'status-ongoing' : w.status === 'notified' ? 'risk-none' : 'risk-blocked')}</td>
          <td>${fmtDate(w.created_at)}</td>
        </tr>`
    );
  }
  document.querySelectorAll('#waitlist-tabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('#waitlist-tabs .tab').forEach((t) => t.classList.remove('active'));
      tab.classList.add('active');
      load(tab.dataset.status);
    });
  });
  load('pending');
}


let activeChatCustomerId = null;

async function viewChat(root) {
  root.innerHTML = `
    <div class="grid-2" style="grid-template-columns: 280px 1fr; align-items:start;">
      <div class="panel" id="chat-threads" style="margin-bottom:0;">Loading…</div>
      <div class="panel" id="chat-pane" style="margin-bottom:0;"><div class="empty">Select a conversation.</div></div>
    </div>
  `;
  await loadChatThreads();
}

async function loadChatThreads() {
  const threads = await api('/chat');
  const el = document.getElementById('chat-threads');
  el.innerHTML = threads.length ? threads.map((t) => `
    <div class="manifest-line" style="cursor:pointer;" data-cid="${t.customer_id}">
      <span class="label accounts-avatar-cell">${avatarHtml(t.customer_profile_picture_url, t.customer_name, 'sm')} ${esc(t.customer_name)}${Number(t.unread_count) ? ` <span class="badge status-pending_review">${t.unread_count}</span>` : ''}</span>
    </div>`).join('') : `<div class="empty">No conversations yet.</div>`;
  el.querySelectorAll('[data-cid]').forEach((row) =>
    row.addEventListener('click', () => openChatThread(Number(row.dataset.cid)))
  );
}

async function openChatThread(customerId) {
  activeChatCustomerId = customerId;
  const pane = document.getElementById('chat-pane');
  pane.innerHTML = `<div class="empty">Loading…</div>`;
  const msgs = await api(`/chat/${customerId}`);
  api(`/chat/${customerId}/read`, { method: 'PATCH' }).catch(() => {});
  state.socket?.emit('watch_chat', customerId);

  pane.innerHTML = `
    <div id="chat-msg-list" style="max-height:420px; overflow-y:auto; margin-bottom:12px;">
      ${msgs.map(chatMsgLine).join('') || `<div class="empty">No messages yet.</div>`}
    </div>
    <div class="inline-form">
      <div style="flex:3;"><input type="text" id="chat-reply-input" placeholder="Type a reply…" /></div>
      <button class="btn primary" id="chat-reply-btn">Send</button>
    </div>
  `;
  const list = document.getElementById('chat-msg-list');
  list.scrollTop = list.scrollHeight;

  document.getElementById('chat-reply-btn').addEventListener('click', sendChatReply);
  document.getElementById('chat-reply-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendChatReply(); });
}

function chatMsgLine(m) {
  const isMe = m.sender_role === 'admin';
  // Same freshest-first fallback as the customer widget's renderChatMsg:
  // for our own messages prefer the live state.user picture, since it may
  // have just been updated in this same session.
  const avatarUrl = isMe ? (state.user?.profile_picture_url || m.sender_profile_picture_url) : m.sender_profile_picture_url;
  return `<div class="manifest-line accounts-avatar-cell">
    ${avatarHtml(avatarUrl, isMe ? state.user?.email : 'Customer', 'sm')}
    <span class="label"><strong>${isMe ? 'You' : 'Customer'}:</strong> ${esc(m.message)}</span>
  </div>`;
}

async function sendChatReply() {
  const input = document.getElementById('chat-reply-input');
  const message = input.value.trim();
  if (!message || !activeChatCustomerId) return;
  input.value = '';
  try {
    await api(`/chat/${activeChatCustomerId}`, { method: 'POST', body: { message } });
  } catch (err) { toast(err.message, 'err'); }
}

// ============================================================
// SETTINGS
// ============================================================

// Each of these used to be a tab buried inside one big "Settings" page.
// They're now standalone sidebar modules (see admin.html + the VIEWS/
// TITLES maps below) - viewSettings itself is now just "Terms &
// Deposits", the one section that's genuinely generic business config
// rather than its own rule engine.
async function viewSettings(root) { await renderBusinessSettings(root); }
async function viewShopLocation(root) { await renderShopLocation(root); }
async function viewDeliveryZones(root) { await renderDeliveryZones(root); }
async function viewAddons(root) { await renderAddons(root); }
async function viewPackages(root) { await renderPackages(root); }
async function viewGuestCountRules(root) { await renderGuestCountRules(root); }
async function viewSeasonalPricing(root) { await renderSeasonalPricing(root); }
async function viewPaymentQr(root) { await renderPaymentQr(root); }

// ---------- Payment QR (Phase 2, item #7) ----------
// Static personal/business GCash/Maya QR images shown on quotations/
// receipts. NOT a PayMongo/live-payment integration - payment confirmation
// still happens the existing way (customer submits proof, admin reviews
// and marks the booking paid by hand).
async function renderPaymentQr(root) {
  const [codes, s] = await Promise.all([api('/settings/payment-qr-codes/all'), api('/settings/business')]);
  root.innerHTML = `
    <div class="panel">
      <h3>Static payment QR codes</h3>
      <p class="hint">Upload a screenshot of your own GCash/Maya (or other) QR code - this is just a static image shown on quotations and receipts so customers know where to send payment. There's no live PayMongo/API integration; you still confirm each payment by hand from the proof the customer sends, same as today.</p>
      ${codes.length ? `
      <div class="qr-admin-grid">
        ${codes.map((c) => `
          <div class="qr-admin-card" data-id="${c.id}">
            <img src="${esc(c.image_url)}" alt="${esc(c.provider)}" />
            <div><strong>${esc(c.provider)}</strong></div>
            <div class="hint">${esc(c.account_name || '')}${c.account_name && c.account_number ? ' · ' : ''}${esc(c.account_number || '')}</div>
            <div class="hint">${badge(c.is_active ? 'active' : 'inactive', c.is_active ? 'risk-none' : 'risk-blocked')}</div>
            <div class="action-row" style="margin-top:8px;">
              <button class="btn small toggle-qr-btn" data-active="${c.is_active}">${c.is_active ? 'Deactivate' : 'Activate'}</button>
              <button class="btn small delete-qr-btn">&times;</button>
            </div>
          </div>`).join('')}
      </div>` : `<div class="empty">No payment QR codes uploaded yet.</div>`}

      <h4 style="margin-top:18px;">Add a QR code</h4>
      <div class="inline-form">
        <div><label>Provider</label><input type="text" id="qr-provider" placeholder="e.g. GCash" /></div>
        <div><label>Account name</label><input type="text" id="qr-account-name" placeholder="e.g. Juan D." /></div>
        <div><label>Account/phone number</label><input type="text" id="qr-account-number" placeholder="e.g. 09xx xxx xxxx" /></div>
        <div><label>QR image</label><input type="file" id="qr-image" accept="image/png,image/jpeg,image/webp" /></div>
        <button class="btn primary" id="add-qr-btn" style="align-self:flex-end;">Upload</button>
      </div>
    </div>
    <div class="panel">
      <h3>Payment instructions</h3>
      <p class="hint">Optional note shown alongside the QR code(s), e.g. what to send and how to confirm.</p>
      <textarea id="qr-instructions" rows="3" style="width:100%;" placeholder="e.g. Please send the exact amount shown above, then message us your reference number so we can confirm.">${esc(s.payment_instructions || '')}</textarea>
      <div class="action-row"><button class="btn primary" id="save-qr-instructions-btn">Save instructions</button></div>
    </div>
  `;

  root.querySelectorAll('.toggle-qr-btn').forEach((btn) => {
    const card = btn.closest('.qr-admin-card');
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/payment-qr-codes/${card.dataset.id}`, { method: 'PATCH', body: { is_active: btn.dataset.active !== 'true' } });
        renderPaymentQr(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  root.querySelectorAll('.delete-qr-btn').forEach((btn) => {
    const card = btn.closest('.qr-admin-card');
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this payment QR code?')) return;
      try {
        await api(`/settings/payment-qr-codes/${card.dataset.id}`, { method: 'DELETE' });
        renderPaymentQr(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  guardedClick('add-qr-btn', async () => {
    const provider = document.getElementById('qr-provider').value.trim();
    const account_name = document.getElementById('qr-account-name').value.trim();
    const account_number = document.getElementById('qr-account-number').value.trim();
    const fileInput = document.getElementById('qr-image');
    const file = fileInput.files[0];
    if (!provider || !file) {
      toast('Provider name and a QR image are both required.', 'err');
      return;
    }
    const formData = new FormData();
    formData.append('provider', provider);
    if (account_name) formData.append('account_name', account_name);
    if (account_number) formData.append('account_number', account_number);
    formData.append('image', file);

    try {
      // Bypass the shared api() helper here - it always JSON-stringifies
      // the body, which can't carry a file. Same auth/refresh handling
      // isn't critical for this rarely-used admin upload button, so a
      // direct fetch (auth header only) keeps this simple.
      const res = await fetch('/settings/payment-qr-codes', {
        method: 'POST',
        headers: { ...authHeaders() },
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || 'Upload failed');
      }
      toast('Payment QR code uploaded.', 'ok');
      renderPaymentQr(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  guardedClick('save-qr-instructions-btn', async () => {
    try {
      await api('/settings/business', {
        method: 'PATCH',
        body: { payment_instructions: document.getElementById('qr-instructions').value.trim() },
      });
      toast('Payment instructions saved.', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
}

// Two date ranges [aStart,aEnd] and [bStart,bEnd] overlap iff aStart <= bEnd
// AND bStart <= aEnd. Used purely for the client-side "overlaps" hint -
// the server always resolves overlaps at quote/booking time regardless.
function datesOverlap(aStart, aEnd, bStart, bEnd) {
  return new Date(aStart) <= new Date(bEnd) && new Date(bStart) <= new Date(aEnd);
}

async function renderSeasonalPricing(root, editingId = null) {
  const rules = await api('/settings/seasonal-pricing-rules');
  const editingRule = editingId ? rules.find((r) => r.id === editingId) : null;
  const editType = editingRule ? editingRule.surcharge_type : 'percent';

  root.innerHTML = `
    <div class="panel">
      <h3>Seasonal / peak pricing surcharges</h3>
      <p class="hint">A surcharge added on top of the item rental subtotal (not add-ons or delivery) for any booking whose event date falls inside the range - e.g. wedding season or the Christmas/New Year rush. A rule can be a <strong>%</strong> of the subtotal or a <strong>flat peso fee</strong>. If a date falls inside more than one active range, only the rule with the larger computed amount applies for that booking - not stacked. Changing or deactivating a rule never affects bookings already made under it.</p>
      ${table(['Name', 'Dates', 'Surcharge', 'Status', 'Overlaps', ''], rules, (r) => {
        const overlapping = rules.filter((o) => o.id !== r.id && o.is_active && r.is_active && datesOverlap(r.start_date, r.end_date, o.start_date, o.end_date));
        return `
        <tr data-id="${r.id}" class="${editingId === r.id ? 'row-highlight' : ''}">
          <td>${esc(r.name)}</td>
          <td>${fmtDate(r.start_date)} - ${fmtDate(r.end_date)}</td>
          <td>${r.surcharge_type === 'flat' ? money(r.surcharge_amount) + ' flat' : r.surcharge_percent + '%'}</td>
          <td>${badge(r.is_active ? 'active' : 'inactive', r.is_active ? 'risk-none' : 'risk-blocked')}</td>
          <td>${overlapping.length ? `<span class="hint" title="${overlapping.map((o) => esc(o.name)).join(', ')}">${overlapping.length} rule${overlapping.length > 1 ? 's' : ''}</span>` : '<span class="hint">-</span>'}</td>
          <td>
            <button class="btn small edit-seasonal-btn">Edit</button>
            <button class="btn small toggle-seasonal-btn" data-active="${r.is_active}">${r.is_active ? 'Deactivate' : 'Activate'}</button>
            <button class="btn small delete-seasonal-btn">&times;</button>
          </td>
        </tr>`;
      })}
      ${rules.length === 0 ? '<div class="empty">No seasonal pricing rules yet - add one below.</div>' : ''}
      <div class="inline-form" style="margin-top:14px; flex-wrap:wrap;">
        <div><label>Name</label><input type="text" id="season-name" placeholder="e.g. Wedding Season" value="${editingRule ? esc(editingRule.name) : ''}" /></div>
        <div><label>Start date</label><input type="date" id="season-start" value="${editingRule ? editingRule.start_date.slice(0, 10) : ''}" /></div>
        <div><label>End date</label><input type="date" id="season-end" value="${editingRule ? editingRule.end_date.slice(0, 10) : ''}" /></div>
        <div><label>Surcharge type</label>
          <select id="season-type">
            <option value="percent" ${editType === 'percent' ? 'selected' : ''}>% of subtotal</option>
            <option value="flat" ${editType === 'flat' ? 'selected' : ''}>Flat peso fee</option>
          </select>
        </div>
        <div id="season-percent-wrap"><label>Surcharge %</label><input type="number" id="season-percent" min="0.01" step="0.01" placeholder="e.g. 15" value="${editingRule && editType === 'percent' ? editingRule.surcharge_percent : ''}" /></div>
        <div id="season-amount-wrap" style="display:none;"><label>Flat amount (₱)</label><input type="number" id="season-amount" min="0.01" step="0.01" placeholder="e.g. 500" value="${editingRule && editType === 'flat' ? editingRule.surcharge_amount : ''}" /></div>
        <button class="btn primary" id="save-season-btn" style="align-self:flex-end;">${editingRule ? 'Save changes' : 'Add rule'}</button>
        ${editingRule ? '<button class="btn small" id="cancel-edit-season-btn" style="align-self:flex-end;">Cancel</button>' : ''}
      </div>
    </div>

    <div class="panel">
      <h3>Test a date</h3>
      <p class="hint">Check which rule (if any) would apply to a given event date, and what it would add to a sample subtotal.</p>
      <div class="inline-form">
        <div><label>Event date</label><input type="date" id="test-season-date" /></div>
        <div><label>Sample item subtotal (₱)</label><input type="number" id="test-season-subtotal" min="0" step="1" placeholder="e.g. 5000" value="5000" /></div>
        <button class="btn" id="test-season-btn" style="align-self:flex-end;">Preview</button>
      </div>
      <div id="season-test-result" style="margin-top:12px;"></div>
    </div>
  `;

  const typeSelect = document.getElementById('season-type');
  const syncTypeFields = () => {
    const isFlat = typeSelect.value === 'flat';
    document.getElementById('season-percent-wrap').style.display = isFlat ? 'none' : '';
    document.getElementById('season-amount-wrap').style.display = isFlat ? '' : 'none';
  };
  typeSelect.addEventListener('change', syncTypeFields);
  syncTypeFields();

  document.querySelectorAll('.toggle-seasonal-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/seasonal-pricing-rules/${tr.dataset.id}`, { method: 'PATCH', body: { is_active: btn.dataset.active !== 'true' } });
        renderSeasonalPricing(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  document.querySelectorAll('.edit-seasonal-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', () => renderSeasonalPricing(root, Number(tr.dataset.id)));
  });
  document.getElementById('cancel-edit-season-btn')?.addEventListener('click', () => renderSeasonalPricing(root));
  document.querySelectorAll('.delete-seasonal-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this seasonal pricing rule?')) return;
      try {
        await api(`/settings/seasonal-pricing-rules/${tr.dataset.id}`, { method: 'DELETE' });
        toast('Rule deleted.', 'ok');
        renderSeasonalPricing(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  guardedClick('save-season-btn', async () => {
    const name = document.getElementById('season-name').value.trim();
    const start_date = document.getElementById('season-start').value;
    const end_date = document.getElementById('season-end').value;
    const surcharge_type = document.getElementById('season-type').value;
    const surcharge_percent = Number(document.getElementById('season-percent').value);
    const surcharge_amount = Number(document.getElementById('season-amount').value);
    if (!name || !start_date || !end_date) { toast('Fill in name and both dates.', 'err'); return; }
    if (surcharge_type === 'percent' && (!surcharge_percent || surcharge_percent <= 0)) {
      toast('Enter a positive surcharge %.', 'err'); return;
    }
    if (surcharge_type === 'flat' && (!surcharge_amount || surcharge_amount <= 0)) {
      toast('Enter a positive flat peso amount.', 'err'); return;
    }
    const body = { name, start_date, end_date, surcharge_type, surcharge_percent, surcharge_amount };
    try {
      if (editingRule) {
        await api(`/settings/seasonal-pricing-rules/${editingRule.id}`, { method: 'PATCH', body });
        toast('Seasonal pricing rule updated.', 'ok');
      } else {
        await api('/settings/seasonal-pricing-rules', { method: 'POST', body });
        toast('Seasonal pricing rule saved.', 'ok');
      }
      renderSeasonalPricing(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  guardedClick('test-season-btn', async () => {
    const event_date = document.getElementById('test-season-date').value;
    const item_subtotal = Number(document.getElementById('test-season-subtotal').value) || 0;
    const resultEl = document.getElementById('season-test-result');
    if (!event_date) { toast('Pick an event date to test.', 'err'); return; }
    try {
      const r = await api(`/settings/seasonal-pricing-preview?event_date=${event_date}&item_subtotal=${item_subtotal}`);
      resultEl.innerHTML = r.rule_name
        ? `<div class="manifest-line"><span class="label"><strong>${esc(r.rule_name)}</strong> applies</span><span class="figure">+${money(r.amount)}</span></div>
           <div class="hint">${r.type === 'flat' ? 'Flat fee' : `${r.percent}% of the ₱${item_subtotal} sample subtotal`}</div>`
        : `<div class="empty">No active seasonal rule covers ${fmtDate(event_date)}.</div>`;
    } catch (err) { toast(err.message, 'err'); }
  }, 'Testing…');
}

async function viewBlackoutDates(root) { await renderBlackoutDates(root); }

// Business-wide "we're closed" date ranges - separate from per-item stock
// availability. Modeled directly on renderSeasonalPricing above (same
// date-range + is_active CRUD shape), minus the surcharge-type fields.
async function renderBlackoutDates(root, editingId = null) {
  const dates = await api('/settings/blackout-dates');
  const editingRule = editingId ? dates.find((r) => r.id === editingId) : null;

  root.innerHTML = `
    <div class="panel">
      <h3>Blackout dates</h3>
      <p class="hint">Dates closed to new bookings altogether - warehouse moves, company holidays, fleet maintenance, etc. This blocks customer self-service booking entirely for the range, regardless of item stock; admins can still book a customer in manually if they want to make an exception. Deactivating a rule keeps its date range on file (handy for a closure that repeats every year) without deleting it.</p>
      ${table(['Reason', 'Dates', 'Status', 'Overlaps', ''], dates, (r) => {
        const overlapping = dates.filter((o) => o.id !== r.id && o.is_active && r.is_active && datesOverlap(r.start_date, r.end_date, o.start_date, o.end_date));
        return `
        <tr data-id="${r.id}" class="${editingId === r.id ? 'row-highlight' : ''}">
          <td>${esc(r.reason)}</td>
          <td>${fmtDate(r.start_date)} - ${fmtDate(r.end_date)}</td>
          <td>${badge(r.is_active ? 'active' : 'inactive', r.is_active ? 'risk-none' : 'risk-blocked')}</td>
          <td>${overlapping.length ? `<span class="hint" title="${overlapping.map((o) => esc(o.reason)).join(', ')}">${overlapping.length} range${overlapping.length > 1 ? 's' : ''}</span>` : '<span class="hint">-</span>'}</td>
          <td>
            <button class="btn small edit-blackout-btn">Edit</button>
            <button class="btn small toggle-blackout-btn" data-active="${r.is_active}">${r.is_active ? 'Deactivate' : 'Activate'}</button>
            <button class="btn small delete-blackout-btn">&times;</button>
          </td>
        </tr>`;
      })}
      ${dates.length === 0 ? '<div class="empty">No blackout dates yet - add one below.</div>' : ''}
      <div class="inline-form" style="margin-top:14px; flex-wrap:wrap;">
        <div><label>Reason</label><input type="text" id="blackout-reason" placeholder="e.g. Warehouse inventory count" value="${editingRule ? esc(editingRule.reason) : ''}" /></div>
        <div><label>Start date</label><input type="date" id="blackout-start" value="${editingRule ? editingRule.start_date.slice(0, 10) : ''}" /></div>
        <div><label>End date</label><input type="date" id="blackout-end" value="${editingRule ? editingRule.end_date.slice(0, 10) : ''}" /></div>
        <button class="btn primary" id="save-blackout-btn" style="align-self:flex-end;">${editingRule ? 'Save changes' : 'Add blackout date'}</button>
        ${editingRule ? '<button class="btn small" id="cancel-edit-blackout-btn" style="align-self:flex-end;">Cancel</button>' : ''}
      </div>
    </div>
  `;

  document.querySelectorAll('.toggle-blackout-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/blackout-dates/${tr.dataset.id}`, { method: 'PATCH', body: { is_active: btn.dataset.active !== 'true' } });
        renderBlackoutDates(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  document.querySelectorAll('.edit-blackout-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', () => renderBlackoutDates(root, Number(tr.dataset.id)));
  });
  document.getElementById('cancel-edit-blackout-btn')?.addEventListener('click', () => renderBlackoutDates(root));
  document.querySelectorAll('.delete-blackout-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this blackout date?')) return;
      try {
        await api(`/settings/blackout-dates/${tr.dataset.id}`, { method: 'DELETE' });
        toast('Blackout date deleted.', 'ok');
        renderBlackoutDates(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  guardedClick('save-blackout-btn', async () => {
    const reason = document.getElementById('blackout-reason').value.trim();
    const start_date = document.getElementById('blackout-start').value;
    const end_date = document.getElementById('blackout-end').value;
    if (!reason || !start_date || !end_date) { toast('Fill in a reason and both dates.', 'err'); return; }
    if (new Date(end_date) < new Date(start_date)) { toast('End date must be on or after the start date.', 'err'); return; }
    const body = { reason, start_date, end_date };
    try {
      if (editingRule) {
        await api(`/settings/blackout-dates/${editingRule.id}`, { method: 'PATCH', body });
        toast('Blackout date updated.', 'ok');
      } else {
        await api('/settings/blackout-dates', { method: 'POST', body });
        toast('Blackout date saved.', 'ok');
      }
      renderBlackoutDates(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderGuestCountRules(root, editingId = null) {
  const [rules, itemTypes] = await Promise.all([api('/settings/guest-count-rules'), getItemTypes()]);
  const editingRule = editingId ? rules.find((r) => r.id === editingId) : null;
  const usedItemTypeIds = new Set(rules.map((r) => r.item_type_id));
  // When adding a new rule, only offer item types that don't already have
  // one - POST is an upsert-by-item_type_id, so picking an already-ruled
  // type from this dropdown would silently overwrite it. Editing a rule
  // still uses PATCH by id, so that flow is unaffected.
  const availableItemTypes = editingRule ? itemTypes : itemTypes.filter((it) => !usedItemTypeIds.has(it.id));
  const hasSpaceRules = rules.some((r) => r.space_sqm_per_unit != null);

  root.innerHTML = `
    <div class="panel">
      <h3>Guest-count suggestion rules</h3>
      <p class="hint">For each item type, set how many units to suggest per guest (e.g. 0.125 = 1 unit per 8 guests, 1 = 1 unit per guest). <strong>Minimum</strong> is a floor so tiny guest counts never suggest zero. <strong>Buffer</strong> is extra units always added on top (spares for breakage). <strong>Space/unit</strong> is optional footprint (sqm) for items that take up floor space (tables, tents) - set it to unlock space-planning below. These power the "how many do I need?" suggester on the customer booking form.</p>
      ${table(['Item type', 'Units/guest', 'Minimum', 'Buffer', 'Space/unit (sqm)', 'Notes', ''], rules, (r) => `
        <tr data-id="${r.id}" class="${editingId === r.id ? 'row-highlight' : ''}">
          <td>${esc(r.item_type_name)}</td>
          <td>${r.ratio_per_guest}</td>
          <td>${r.minimum_quantity || 0}</td>
          <td>${r.buffer_quantity || 0}</td>
          <td>${r.space_sqm_per_unit != null ? r.space_sqm_per_unit : '<span class="hint">-</span>'}</td>
          <td class="hint">${esc(r.notes || '-')}</td>
          <td>
            <button class="btn small edit-rule-btn">Edit</button>
            <button class="btn small delete-rule-btn">&times;</button>
          </td>
        </tr>`)}
      ${rules.length === 0 ? '<div class="empty">No guest-count rules yet - add one below.</div>' : ''}
      <div class="inline-form" style="margin-top:14px; flex-wrap:wrap;">
        <div><label>Item type</label>
          <select id="rule-item-type" ${editingRule ? 'disabled' : ''}>
            ${(editingRule ? itemTypes : availableItemTypes).map((it) => `<option value="${it.id}" ${editingRule && it.id === editingRule.item_type_id ? 'selected' : ''}>${esc(it.name)}</option>`).join('') || '<option value="">All item types already have a rule</option>'}
          </select>
        </div>
        <div><label>Units per guest</label><input type="number" id="rule-ratio" min="0.01" step="0.01" placeholder="e.g. 0.125" value="${editingRule ? editingRule.ratio_per_guest : ''}" /></div>
        <div><label>Minimum</label><input type="number" id="rule-minimum" min="0" step="1" placeholder="0" value="${editingRule ? editingRule.minimum_quantity || 0 : ''}" /></div>
        <div><label>Buffer</label><input type="number" id="rule-buffer" min="0" step="1" placeholder="0" value="${editingRule ? editingRule.buffer_quantity || 0 : ''}" /></div>
        <div><label>Space/unit (sqm, optional)</label><input type="number" id="rule-space" min="0.01" step="0.01" placeholder="e.g. 3.5" value="${editingRule && editingRule.space_sqm_per_unit != null ? editingRule.space_sqm_per_unit : ''}" /></div>
        <div style="flex:1 1 200px;"><label>Notes (optional)</label><input type="text" id="rule-notes" placeholder="e.g. matches our 8-seat rounds" value="${editingRule ? esc(editingRule.notes || '') : ''}" /></div>
        <button class="btn primary" id="save-rule-btn" style="align-self:flex-end;">${editingRule ? 'Save changes' : 'Add rule'}</button>
        ${editingRule ? '<button class="btn small" id="cancel-edit-rule-btn" style="align-self:flex-end;">Cancel</button>' : ''}
      </div>
    </div>

    <div class="panel">
      <h3>Test a guest count</h3>
      <p class="hint">See exactly what the customer booking form would suggest - including whether you actually have enough stock, and how much setup space it needs - without leaving this page.</p>
      <div class="inline-form" style="flex-wrap:wrap;">
        <div><label>Guest count</label><input type="number" id="test-guest-count" min="1" step="1" placeholder="e.g. 80" /></div>
        <div><label>Event date (optional - checks real stock)</label><input type="date" id="test-guest-date" /></div>
        <div><label>Venue size, sqm (optional)</label><input type="number" id="test-venue-sqm" min="1" step="1" placeholder="e.g. 100" /></div>
        <button class="btn" id="test-guest-count-btn" style="align-self:flex-end;">Preview suggestions</button>
      </div>
      <div id="guest-count-test-result" style="margin-top:12px;"></div>
    </div>

    <div class="panel">
      <h3>How many guests can we serve right now?</h3>
      <p class="hint">The real ceiling - computed from what's actually in stock (not damaged/retired), not just ratio math. Add an event date to check what's still free that specific day instead of your total fleet.</p>
      <div class="inline-form">
        <div><label>Event date (optional)</label><input type="date" id="capacity-date" /></div>
        <button class="btn" id="capacity-check-btn" style="align-self:flex-end;">Check capacity</button>
      </div>
      <div id="capacity-result" style="margin-top:12px;"></div>
    </div>
  `;

  document.querySelectorAll('.delete-rule-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      if (!confirm('Remove this guest-count rule?')) return;
      try {
        await api(`/settings/guest-count-rules/${tr.dataset.id}`, { method: 'DELETE' });
        toast('Rule removed.', 'ok');
        renderGuestCountRules(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  document.querySelectorAll('.edit-rule-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', () => renderGuestCountRules(root, Number(tr.dataset.id)));
  });
  document.getElementById('cancel-edit-rule-btn')?.addEventListener('click', () => renderGuestCountRules(root));

  guardedClick('save-rule-btn', async () => {
    const ratio_per_guest = Number(document.getElementById('rule-ratio').value);
    const minimum_quantity = Number(document.getElementById('rule-minimum').value) || 0;
    const buffer_quantity = Number(document.getElementById('rule-buffer').value) || 0;
    const notes = document.getElementById('rule-notes').value.trim();
    const spaceRaw = document.getElementById('rule-space').value.trim();
    const space_sqm_per_unit = spaceRaw === '' ? null : Number(spaceRaw);
    if (!ratio_per_guest || ratio_per_guest <= 0) { toast('Enter a positive units-per-guest value.', 'err'); return; }
    try {
      if (editingRule) {
        await api(`/settings/guest-count-rules/${editingRule.id}`, {
          method: 'PATCH', body: { ratio_per_guest, minimum_quantity, buffer_quantity, notes, space_sqm_per_unit },
        });
        toast('Rule updated.', 'ok');
      } else {
        const item_type_id = Number(document.getElementById('rule-item-type').value);
        if (!item_type_id) { toast('Every item type already has a rule - edit an existing one instead.', 'err'); return; }
        await api('/settings/guest-count-rules', {
          method: 'POST', body: { item_type_id, ratio_per_guest, minimum_quantity, buffer_quantity, notes, space_sqm_per_unit },
        });
        toast('Rule saved.', 'ok');
      }
      renderGuestCountRules(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  guardedClick('test-guest-count-btn', async () => {
    const guest_count = Number(document.getElementById('test-guest-count').value);
    const event_date = document.getElementById('test-guest-date').value;
    const venue_sqm = document.getElementById('test-venue-sqm').value;
    const resultEl = document.getElementById('guest-count-test-result');
    if (!guest_count || guest_count <= 0) { toast('Enter a positive guest count.', 'err'); return; }
    try {
      const qs = new URLSearchParams({ guest_count });
      if (event_date) qs.set('event_date', event_date);
      if (venue_sqm) qs.set('venue_sqm', venue_sqm);
      const { suggestions, space_estimate, max_guests_by_venue_sqm } = await api(`/settings/guest-count-suggestion?${qs.toString()}`);
      let html = suggestions.length ? table(['Item type', 'Suggested qty', 'Breakdown', ...(event_date ? ['Stock for date'] : [])], suggestions, (s) => `
        <tr class="${s.enough_stock === false ? 'row-warning' : ''}">
          <td>${esc(s.item_type_name)}</td>
          <td><strong>${s.suggested_quantity}</strong></td>
          <td class="hint">ceil(${guest_count} × ratio) = ${s.ratio_quantity - s.buffer_quantity}${s.buffer_quantity ? ` + ${s.buffer_quantity} buffer` : ''}${s.minimum_quantity > s.ratio_quantity ? `, floored to minimum ${s.minimum_quantity}` : ''}</td>
          ${event_date ? `<td>${s.enough_stock === false ? `<span style="color:#b3261e;">only ${s.remaining_for_date} left ⚠️</span>` : `${s.remaining_for_date} free ✓`}</td>` : ''}
        </tr>`) : '<div class="empty">No guest-count rules configured yet.</div>';
      if (space_estimate) {
        html += `<div class="manifest-line" style="margin-top:10px;"><span class="label">Estimated setup space needed</span><span class="figure">${space_estimate.total_sqm} sqm</span></div>`;
      }
      if (venue_sqm && max_guests_by_venue_sqm != null) {
        const short = max_guests_by_venue_sqm < guest_count;
        html += `<div class="manifest-line ${short ? '' : ''}"><span class="label">A ${venue_sqm} sqm venue can fit about</span><span class="figure" style="${short ? 'color:#b3261e;' : ''}">${max_guests_by_venue_sqm} guests</span></div>`;
        if (short) html += `<p class="hint" style="color:#b3261e;">That's fewer than the ${guest_count} guests you're planning for - the venue may be tight for this setup.</p>`;
      } else if (venue_sqm && max_guests_by_venue_sqm == null) {
        html += `<p class="hint">Set Space/unit on at least one rule above to estimate venue capacity.</p>`;
      }
      resultEl.innerHTML = html;
    } catch (err) { toast(err.message, 'err'); }
  }, 'Testing…');

  guardedClick('capacity-check-btn', async () => {
    const event_date = document.getElementById('capacity-date').value;
    const resultEl = document.getElementById('capacity-result');
    try {
      const qs = event_date ? `?event_date=${event_date}` : '';
      const capacity = await api(`/settings/guest-count-capacity${qs}`);
      if (capacity.max_guests == null) {
        resultEl.innerHTML = `<div class="empty">${esc(capacity.note || 'No guest-count rules configured yet.')}</div>`;
        return;
      }
      resultEl.innerHTML = `
        <div class="manifest-line"><span class="label">${event_date ? `Max guests still bookable for ${fmtDate(event_date)}` : 'Max guests your total fleet can currently serve'}</span><span class="figure">${capacity.max_guests}</span></div>
        <p class="hint">Bottleneck item: <strong>${esc(capacity.bottleneck_item_type_name || '-')}</strong> - this is the item that runs out first.</p>
        ${table(['Item type', event_date ? 'Free for date' : 'Owned & usable', 'Guests it can support'], capacity.breakdown, (b) => `
          <tr class="${b.item_type_name === capacity.bottleneck_item_type_name ? 'row-warning' : ''}">
            <td>${esc(b.item_type_name)}</td>
            <td>${b.stock}</td>
            <td>${b.max_guests}</td>
          </tr>`)}
      `;
    } catch (err) { toast(err.message, 'err'); }
  }, 'Checking…');
}

async function renderPackages(root) {
  const [packages, itemTypes] = await Promise.all([api('/settings/packages/all'), getItemTypes()]);
  root.innerHTML = `
    <div class="panel">
      <h3>Package bundles</h3>
      <p class="hint">A package auto-fills the customer's cart with a preset list of item types/quantities - it's a shortcut for booking, not a separate discount engine. package_price shown to the customer is a reference price only; the actual booking total still uses each item type's normal rate.</p>
      ${packages.length ? packages.map((p) => `
        <div class="manifest-line" style="flex-direction:column; align-items:flex-start; border-bottom:1px solid var(--border);" data-id="${p.id}">
          <div style="display:flex; gap:12px; align-items:flex-start; width:100%;">
            ${p.image_url ? `<img src="${p.image_url}" alt="${esc(p.name)}" style="width:70px; height:70px; object-fit:cover; border-radius:8px; flex-shrink:0;" />` : `<div style="width:70px; height:70px; border-radius:8px; background:var(--panel); border:1px dashed var(--line); flex-shrink:0; display:flex; align-items:center; justify-content:center; font-size:11px; color:var(--muted); text-align:center;">No photo</div>`}
            <div style="flex:1;">
              <span class="label"><strong>${esc(p.name)}</strong> ${p.is_active ? '' : '<span class="hint">(inactive)</span>'} ${p.package_price ? `- ${money(p.package_price)}` : ''}</span>
              <br><span class="hint">${p.items.map((i) => `${i.quantity}× ${esc(i.item_type_name)}`).join(', ')}</span>
              <div class="action-row" style="margin-top:6px; flex-wrap:wrap;">
                <button class="btn small toggle-package-btn" data-id="${p.id}" data-active="${p.is_active}">${p.is_active ? 'Deactivate' : 'Activate'}</button>
                <input type="file" class="package-photo-input" accept="image/jpeg,image/png,image/webp" style="max-width:180px;" />
                <button class="btn small upload-package-photo-btn" data-id="${p.id}">${p.image_url ? 'Replace photo' : 'Upload photo'}</button>
              </div>
            </div>
          </div>
        </div>`).join('') : `<div class="empty">No packages yet.</div>`}
    </div>
    <div class="panel">
      <h3>New package</h3>
      <div><label>Name</label><input type="text" id="pkg-name" placeholder="e.g. Standard 50-pax Package" /></div>
      <div><label>Description (optional)</label><input type="text" id="pkg-desc" /></div>
      <div><label>Reference price (optional, ₱)</label><input type="number" id="pkg-price" min="0" /></div>
      <div id="pkg-items"></div>
      <button class="btn small" id="pkg-add-item-row">+ Add item type</button>
      <div class="action-row" style="margin-top:14px;"><button class="btn primary" id="save-package-btn">Save package</button></div>
      <p class="hint" style="margin-top:8px;">You can upload a photo for the package after saving it - an upload button will appear in the list above.</p>
    </div>
  `;

  root.querySelectorAll('.upload-package-photo-btn').forEach((btn) => {
    const row = btn.closest('.manifest-line');
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const fileInput = row.querySelector('.package-photo-input');
      const file = fileInput.files[0];
      if (!file) { toast('Choose a photo file first.', 'err'); return; }
      const formData = new FormData();
      formData.append('image', file);
      try {
        // Bypass the shared api() helper - it always JSON-stringifies the
        // body, which can't carry a file (same approach as item-type photos).
        const res = await fetch(`/settings/packages/${id}/photo`, {
          method: 'POST',
          headers: { ...authHeaders() },
          body: formData,
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({ error: res.statusText }));
          throw new Error(err.error || 'Upload failed');
        }
        toast('Photo uploaded.', 'ok');
        renderPackages(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  function addItemRow() {
    const row = document.createElement('div');
    row.className = 'inline-form pkg-item-row';
    row.innerHTML = `
      <div><label>Item type</label>
        <select class="pkg-item-type">${itemTypes.map((it) => `<option value="${it.id}">${esc(it.name)}</option>`).join('')}</select>
      </div>
      <div><label>Quantity</label><input type="number" class="pkg-item-qty" min="1" value="1" /></div>
      <button class="btn small remove-item-row">&times;</button>
    `;
    document.getElementById('pkg-items').appendChild(row);
    row.querySelector('.remove-item-row').addEventListener('click', () => row.remove());
  }
  document.getElementById('pkg-add-item-row').addEventListener('click', addItemRow);
  addItemRow();

  document.querySelectorAll('.toggle-package-btn').forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/packages/${btn.dataset.id}`, { method: 'PATCH', body: { is_active: btn.dataset.active !== 'true' } });
        renderPackages(root);
      } catch (err) { toast(err.message, 'err'); }
    })
  );

  guardedClick('save-package-btn', async () => {
    const name = document.getElementById('pkg-name').value.trim();
    if (!name) { toast('Package name is required.', 'err'); return; }
    const items = Array.from(document.querySelectorAll('.pkg-item-row')).map((row) => ({
      item_type_id: Number(row.querySelector('.pkg-item-type').value),
      quantity: Number(row.querySelector('.pkg-item-qty').value),
    })).filter((i) => i.quantity > 0);
    if (!items.length) { toast('Add at least one item to the package.', 'err'); return; }
    try {
      await api('/settings/packages', {
        method: 'POST',
        body: {
          name,
          description: document.getElementById('pkg-desc').value.trim() || null,
          package_price: Number(document.getElementById('pkg-price').value) || null,
          items,
        },
      });
      toast('Package saved.', 'ok');
      renderPackages(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderBusinessSettings(root) {
  const s = await api('/settings/business');
  root.innerHTML = `
    <div class="panel">
      <h3>Deposits, fees &amp; refund windows</h3>
      <p class="hint">These numbers feed directly into the live-rendered Terms &amp; Conditions customers see at booking time.</p>
      <div class="grid-3">
        <div><label>Deposit % (delivery bookings only)</label><input type="number" id="s-deposit" value="${s.deposit_percent}" /></div>
        <div><label>Rental window (hrs)</label><input type="number" id="s-window" value="${s.rental_window_hours}" /></div>
        <div><label>Late fee ₱/hr (kept by admin)</label><input type="number" id="s-late" value="${s.late_fee_per_hour}" /></div>
        <div><label>Cleaning fee ₱/item (kept by admin)</label><input type="number" id="s-clean" value="${s.cleaning_fee_per_item}" /></div>
        <div><label>Full refund if cancelled (days+ before)</label><input type="number" id="s-full-refund-days" value="${s.full_refund_days_before}" /></div>
        <div><label>Damage-report window (hrs, after completion)</label><input type="number" id="s-damage-window" min="1" value="${s.damage_report_window_hours}" /></div>
        <div><label>Late-cancellation fee % (kept from deposit, inside the window above)</label><input type="number" id="s-late-cancel-fee" min="0" max="100" value="${s.late_cancellation_fee_percent ?? 100}" /></div>
        <div><label>No-show fee % (kept from deposit)</label><input type="number" id="s-no-show-fee" min="0" max="100" value="${s.no_show_fee_percent ?? 100}" /></div>
      </div>
      <p class="hint" style="margin-top:8px;">No damage deposit is collected. Cancellations ${'>='} the day threshold above get a full refund of deposit; inside that window, the late-cancellation fee % above is auto-charged against the deposit instead (100% = today's default, the whole deposit). Marking a booking "no-show" always applies the no-show fee %, regardless of the day threshold. Both amounts are recorded on the booking and shown to the customer. Separately, once a booking is marked completed, if no damage report is filed within the window above, it's automatically marked settled (checked hourly) - see the booking detail view.</p>
      <div class="action-row"><button class="btn primary" id="save-business-btn">Save</button></div>
    </div>
    <div class="panel">
      <h3>Management fee (admin's cut for running the business)</h3>
      <p class="hint">This % comes off the top of every completed booking's shared profit pool (revenue minus operational costs) before the remainder is split among all owners by investment %. The managing admin also gets their own investment-% share of what's left, same as everyone else. <strong>This only affects bookings completed after you save - every past transaction keeps the rate that was actually used at the time, so nothing already paid out changes retroactively.</strong></p>
      <div class="grid-3">
        <div><label>Management fee %</label><input type="number" id="s-mgmt-fee" min="0" max="100" step="0.1" value="${s.management_fee_percent}" /></div>
      </div>
      <div class="action-row"><button class="btn primary" id="save-mgmt-fee-btn">Save management fee %</button></div>
    </div>
    <div class="panel">
      <h3>Business registration &amp; tax info (DTI / BIR)</h3>
      <p class="hint">Fill these in once you've registered with DTI and BIR. Nothing else in the app requires
        this - you can keep taking bookings with it blank - but until "Receipts are BIR-registered" is
        turned on, printed receipts are honestly labeled <strong>"Provisional Receipt"</strong> instead of
        "Official Receipt," since an official receipt legally needs a BIR Authority-to-Print or accredited
        system behind it. Turn that switch on only once you actually have that in hand.</p>
      <div class="grid-3">
        <div><label>Registered business name</label><input type="text" id="s-reg-name" value="${esc(s.registered_business_name || '')}" placeholder="As shown on your DTI certificate" /></div>
        <div><label>TIN</label><input type="text" id="s-tin" value="${esc(s.tin || '')}" placeholder="000-000-000-000" /></div>
        <div><label>DTI registration no.</label><input type="text" id="s-dti-no" value="${esc(s.dti_registration_number || '')}" /></div>
        <div><label>BIR Certificate of Registration (2303) no.</label><input type="text" id="s-cor-no" value="${esc(s.bir_cor_number || '')}" /></div>
        <div><label>Receipt Authority-to-Print / CAS accreditation no.</label><input type="text" id="s-atp-no" value="${esc(s.receipt_authority_number || '')}" /></div>
        <div><label>Next receipt number</label><input type="number" id="s-next-receipt-no" min="1" value="${s.next_receipt_number || 1}" /></div>
      </div>
      <label class="checkbox-row" style="margin-top:10px; display:flex; align-items:center; gap:8px;">
        <input type="checkbox" id="s-bir-registered" ${s.receipts_are_bir_registered ? 'checked' : ''} />
        Receipts are BIR-registered (only enable once you have the Authority-to-Print/CAS number above)
      </label>
      <div class="action-row"><button class="btn primary" id="save-tax-btn">Save tax &amp; registration info</button></div>
    </div>
    <div class="panel">
      <h3>Live Terms &amp; Conditions preview</h3>
      <details><summary style="cursor:pointer; color:var(--brand-dark);">Show current customer-facing text</summary>
        <pre class="mono" style="white-space:pre-wrap; font-size:12.5px; max-height:320px; overflow-y:auto; margin-top:10px;" id="terms-preview">Loading…</pre>
      </details>
    </div>
  `;
  api('/settings/terms').then(({ text }) => {
    const preview = document.getElementById('terms-preview');
    if (preview) preview.textContent = text;
  }).catch(() => {
    const preview = document.getElementById('terms-preview');
    if (preview) preview.textContent = 'Terms preview is currently unavailable.';
  });

  guardedClick('save-business-btn', async () => {
    try {
      await api('/settings/business', {
        method: 'PATCH',
        body: {
          deposit_percent: Number(document.getElementById('s-deposit').value),
          rental_window_hours: Number(document.getElementById('s-window').value),
          late_fee_per_hour: Number(document.getElementById('s-late').value),
          cleaning_fee_per_item: Number(document.getElementById('s-clean').value),
          full_refund_days_before: Number(document.getElementById('s-full-refund-days').value),
          partial_refund_days_before: Number(document.getElementById('s-full-refund-days').value),
          damage_report_window_hours: Number(document.getElementById('s-damage-window').value),
          late_cancellation_fee_percent: Number(document.getElementById('s-late-cancel-fee').value),
          no_show_fee_percent: Number(document.getElementById('s-no-show-fee').value),
        },
      });
      toast('Business settings saved.', 'ok');
      renderBusinessSettings(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  guardedClick('save-tax-btn', async () => {
    try {
      const wantsRegistered = document.getElementById('s-bir-registered').checked;
      const atpNo = document.getElementById('s-atp-no').value.trim();
      if (wantsRegistered && !atpNo) {
        toast('Enter your Authority-to-Print/CAS accreditation number before enabling BIR-registered receipts.', 'err');
        return;
      }
      await api('/settings/business', {
        method: 'PATCH',
        body: {
          registered_business_name: document.getElementById('s-reg-name').value.trim() || null,
          tin: document.getElementById('s-tin').value.trim() || null,
          dti_registration_number: document.getElementById('s-dti-no').value.trim() || null,
          bir_cor_number: document.getElementById('s-cor-no').value.trim() || null,
          receipt_authority_number: atpNo || null,
          receipts_are_bir_registered: wantsRegistered,
          next_receipt_number: Number(document.getElementById('s-next-receipt-no').value) || 1,
        },
      });
      toast('Tax & registration info saved.', 'ok');
      renderBusinessSettings(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  guardedClick('save-mgmt-fee-btn', async () => {
    try {
      await api('/settings/business', {
        method: 'PATCH',
        body: { management_fee_percent: Number(document.getElementById('s-mgmt-fee').value) },
      });
      toast('Management fee % saved. This applies to bookings completed from now on.', 'ok');
      renderBusinessSettings(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderShopLocation(root) {
  const s = await api('/settings/business');
  const hasPin = s.business_lat != null && s.business_lng != null;
  root.innerHTML = `
    <div class="panel">
      <h3>Shop / warehouse location</h3>
      <p class="hint">This is the center point every delivery quote (customer typed addresses) is measured from. No live map here - enter the coordinates directly. The easiest way to get them: open Google Maps, find your shop, right-click the exact spot and tap the lat/lng shown at the top of the menu to copy it.</p>
      <div class="grid-3" style="margin-top:12px;">
        <div><label>Latitude</label><input type="text" id="shop-lat" value="${hasPin ? s.business_lat : ''}" placeholder="e.g. 6.244400" /></div>
        <div><label>Longitude</label><input type="text" id="shop-lng" value="${hasPin ? s.business_lng : ''}" placeholder="e.g. 125.053000" /></div>
        <div><label>Max delivery radius (km)</label><input type="number" id="shop-radius" min="1" step="0.5" value="${s.max_delivery_radius_km || 20}" /></div>
      </div>
      <div><label>Label / address (shown to staff)</label><input type="text" id="shop-address" value="${esc(s.business_address || '')}" placeholder="e.g. Purok 3, Poblacion, Polomolok" /></div>
      <div class="action-row"><button class="btn primary" id="save-shop-location-btn">Save shop location</button></div>
      ${!hasPin ? `<p class="hint" style="margin-top:8px;">No location saved yet - falling back to BUSINESS_LAT/BUSINESS_LNG in .env if those are set.</p>` : ''}
    </div>
  `;

  guardedClick('save-shop-location-btn', async () => {
    const lat = Number(document.getElementById('shop-lat').value);
    const lng = Number(document.getElementById('shop-lng').value);
    if (isNaN(lat) || isNaN(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      toast('Enter a valid latitude (-90 to 90) and longitude (-180 to 180) first.', 'err');
      return;
    }
    try {
      await api('/settings/business', {
        method: 'PATCH',
        body: {
          business_lat: lat, business_lng: lng,
          business_address: document.getElementById('shop-address').value.trim() || null,
          max_delivery_radius_km: Number(document.getElementById('shop-radius').value) || 20,
        },
      });
      toast('Shop location saved. Delivery quotes now use this location.', 'ok');
      renderShopLocation(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ============================================================
// Delivery Routes - pick a date, assign delivery bookings to staff,
// auto-sequence each staff member's stops with the nearest-neighbor/2-opt
// optimizer, review it on a Leaflet map, then save.
// ============================================================

let routeMapInstance = null; // Leaflet map is torn down/recreated per render since #route-map is replaced

async function viewDeliveryRoutes(root, params) {
  const date = (params && params.date) || todayISO();
  await renderDeliveryRoutes(root, date);
}

async function renderDeliveryRoutes(root, date) {
  root.innerHTML = `<div class="empty">Loading…</div>`;
  let depot;
  let stops;
  let staffList;
  try {
    [{ depot, stops }, staffList] = await Promise.all([
      api(`/staff/route?date=${encodeURIComponent(date)}`),
      (async () => { if (!state.cache.staff) state.cache.staff = await api('/staff'); return state.cache.staff; })(),
    ]);
  } catch (err) {
    root.innerHTML = `<div class="panel"><div class="empty">Could not load delivery routes: ${esc(err.message)}</div></div>`;
    return;
  }

  const hasDepot = depot && depot.business_lat != null && depot.business_lng != null;

  // Group stops by assigned staff_id; unassigned stops (staff_id null) get
  // their own bucket so the admin can see what still needs a driver.
  const byStaff = new Map();
  const unassigned = [];
  for (const s of stops) {
    if (s.staff_id == null) unassigned.push(s);
    else {
      if (!byStaff.has(s.staff_id)) byStaff.set(s.staff_id, { staff_name: s.staff_name, stops: [] });
      byStaff.get(s.staff_id).stops.push(s);
    }
  }

  const staffOptions = staffList.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');

  root.innerHTML = `
    <div class="panel">
      <h3>Plan delivery routes</h3>
      <p class="hint">Pick a date, assign each delivery to a driver, then optimize to get the shortest stop order starting and ending at the shop.</p>
      <div class="grid-3" style="margin-top:12px; align-items:end;">
        <div><label>Date</label><input type="date" id="route-date" value="${esc(date)}" /></div>
      </div>
      ${!hasDepot ? `<p class="hint" style="color:#b45309; margin-top:8px;">Shop location isn't set yet - set it under <b>Shop Location</b> first so routes can be measured from it.</p>` : ''}
    </div>

    ${!stops.length ? `<div class="panel"><div class="empty">No delivery bookings for this date.</div></div>` : ''}

    ${unassigned.length ? `
    <div class="panel" id="unassigned-panel">
      <h3>Unassigned deliveries (${unassigned.length})</h3>
      ${table(['Time', 'Customer', 'Address', 'Assign to', ''], unassigned, (s) => `
        <tr data-booking="${s.booking_id}">
          <td>${s.start_time ? esc(s.start_time.slice(0,5)) : '-'}</td>
          <td>${esc(s.customer_name)}</td>
          <td>${esc(s.delivery_address || 'No address')}${s.delivery_lat == null ? ' <span class="hint">(not geocoded)</span>' : ''}</td>
          <td><select class="assign-staff-select"><option value="">Choose staff…</option>${staffOptions}</select></td>
          <td><button class="btn small assign-btn">Assign</button></td>
        </tr>`)}
    </div>` : ''}

    <div id="staff-routes-container"></div>

    <div class="panel">
      <h3 id="route-map-title">Route map</h3>
      <div id="route-map" style="height:420px; border-radius:8px;"></div>
      <p class="hint" style="margin-top:8px;">Numbered pins show the optimized stop order for the selected driver below. Click "Optimize" on a driver's card to preview and save their route.</p>
    </div>
  `;

  document.getElementById('route-date').addEventListener('change', (e) => {
    navigate('routes', { date: e.target.value });
  });

  // Wire up "assign" buttons for unassigned stops
  root.querySelectorAll('.assign-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const staffId = tr.querySelector('.assign-staff-select').value;
      if (!staffId) return toast('Choose a staff member first.', 'err');
      try {
        await api('/staff/assign', {
          method: 'POST',
          body: { booking_id: Number(tr.dataset.booking), staff_id: Number(staffId), job_type: 'delivery' },
        });
        toast('Assigned.', 'ok');
        renderDeliveryRoutes(root, date);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  const staffContainer = document.getElementById('staff-routes-container');
  let activeStopsForMap = [];
  let activeDepotForMap = hasDepot ? { lat: Number(depot.business_lat), lng: Number(depot.business_lng) } : null;

  if (!byStaff.size) {
    staffContainer.innerHTML = '';
  } else {
    staffContainer.innerHTML = [...byStaff.entries()].map(([staffId, group]) => {
      const orderedKnown = group.stops.every((s) => s.route_sequence != null);
      return `
      <div class="panel" data-staff="${staffId}">
        <h3>${esc(group.staff_name)} - ${group.stops.length} stop${group.stops.length === 1 ? '' : 's'}</h3>
        ${table(['#', 'Time', 'Customer', 'Address', ''], group.stops.sort((a,b)=>(a.route_sequence||99)-(b.route_sequence||99)), (s) => `
          <tr>
            <td>${s.route_sequence || '-'}</td>
            <td>${s.start_time ? esc(s.start_time.slice(0,5)) : '-'}</td>
            <td>${esc(s.customer_name)}</td>
            <td>${esc(s.delivery_address || 'No address')}${s.delivery_lat == null ? ' <span class="hint">(not geocoded)</span>' : ''}</td>
            <td>${jobStatusBadge(s.job_status)}</td>
          </tr>`)}
        <div class="action-row">
          <button class="btn primary preview-route-btn" data-staff="${staffId}">Optimize route</button>
          ${orderedKnown ? `<span class="hint">Route saved.</span>` : `<span class="hint">Not yet optimized - showing stops unordered.</span>`}
        </div>
        <div class="hint route-distance" data-staff="${staffId}"></div>
      </div>`;
    }).join('');

    staffContainer.querySelectorAll('.preview-route-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!hasDepot) return toast('Set the shop location first.', 'err');
        const staffId = Number(btn.dataset.staff);
        const group = byStaff.get(staffId);
        const bookingIds = group.stops.map((s) => s.booking_id);
        btn.disabled = true;
        btn.textContent = 'Optimizing…';
        try {
          const result = await api('/staff/route/optimize', { method: 'POST', body: { booking_ids: bookingIds } });
          activeStopsForMap = result.ordered_stops;
          activeDepotForMap = result.depot;
          drawRouteMap(activeDepotForMap, activeStopsForMap, group.staff_name);
          document.getElementById('route-map-title').textContent = `Route map - ${group.staff_name}`;
          const distEl = root.querySelector(`.route-distance[data-staff="${staffId}"]`);
          if (distEl) {
            distEl.innerHTML = `Suggested order covers ~${result.distance_km} km round-trip from the shop.
              ${result.skipped_no_geocode ? ` (${result.skipped_no_geocode} stop(s) skipped - no address pin.)` : ''}
              <button class="btn small save-route-btn" data-staff="${staffId}" style="margin-left:8px;">Save this order</button>`;
            distEl.querySelector('.save-route-btn').addEventListener('click', async () => {
              try {
                const orderedIds = result.ordered_stops.map((s) => s.booking_id);
                await api('/staff/route/save', { method: 'PATCH', body: { staff_id: staffId, ordered_booking_ids: orderedIds } });
                toast('Route saved - the driver will see this stop order in their app.', 'ok');
                renderDeliveryRoutes(root, date);
              } catch (err) { toast(err.message, 'err'); }
            });
          }
        } catch (err) {
          toast(err.message, 'err');
        } finally {
          btn.disabled = false;
          btn.textContent = 'Optimize route';
        }
      });
    });
  }

  // Initial map draw: depot only (or nothing) until a route is optimized/previewed
  drawRouteMap(activeDepotForMap, activeStopsForMap, null);
}

function jobStatusBadge(status) {
  if (!status) return badge('unassigned', 'status-inquiry');
  return badge(status.replace('_', ' '), `status-${status === 'assigned' ? 'pending_review' : status === 'completed' ? 'completed' : 'confirmed'}`);
}

function drawRouteMap(depot, orderedStops, driverLabel) {
  const mapEl = document.getElementById('route-map');
  if (!mapEl || typeof L === 'undefined') return;

  if (routeMapInstance) {
    routeMapInstance.remove();
    routeMapInstance = null;
  }

  const center = depot ? [depot.lat, depot.lng] : [6.1164, 125.1716]; // fallback: General Santos area
  routeMapInstance = L.map(mapEl).setView(center, depot ? 12 : 10);
  L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}', {
    attribution: 'Tiles &copy; Esri',
  }).addTo(routeMapInstance);

  const bounds = [];

  if (depot) {
    const depotIcon = L.divIcon({ className: 'route-pin route-pin-depot', html: '&#127968;', iconSize: [28, 28] });
    L.marker([depot.lat, depot.lng], { icon: depotIcon }).addTo(routeMapInstance).bindPopup('Shop (start/end)');
    bounds.push([depot.lat, depot.lng]);
  }

  const geocodedOrdered = orderedStops.filter((s) => s.lat != null && s.lng != null);
  geocodedOrdered.forEach((s) => {
    const icon = L.divIcon({
      className: 'route-pin',
      html: `<div class="route-pin-num">${s.sequence}</div>`,
      iconSize: [26, 26],
    });
    L.marker([s.lat, s.lng], { icon }).addTo(routeMapInstance)
      .bindPopup(`<b>Stop ${s.sequence}</b><br>${esc(s.customer_name || '')}<br>${esc(s.delivery_address || '')}`);
    bounds.push([s.lat, s.lng]);
  });

  if (depot && geocodedOrdered.length) {
    const line = [[depot.lat, depot.lng], ...geocodedOrdered.map((s) => [s.lat, s.lng]), [depot.lat, depot.lng]];
    L.polyline(line, { color: '#2563eb', weight: 3, opacity: 0.7 }).addTo(routeMapInstance);
  }

  if (bounds.length > 1) routeMapInstance.fitBounds(bounds, { padding: [30, 30] });
}

async function renderDeliveryZones(root) {
  const zones = await api('/settings/delivery-zones');
  root.innerHTML = `
    <div class="panel">
      <h3>Delivery zones</h3>
      ${table(['Zone', 'Base fee', 'Per-km rate', 'Max km', ''], zones, (z) => `
        <tr data-id="${z.id}">
          <td><input type="text" class="z-name" value="${esc(z.zone_name)}" /></td>
          <td><input type="number" class="z-base" value="${z.base_fee}" style="width:90px;" /></td>
          <td><input type="number" class="z-rate" value="${z.per_km_rate}" style="width:90px;" /></td>
          <td><input type="number" class="z-max" value="${z.max_km ?? ''}" style="width:80px;" placeholder="∞" /></td>
          <td><button class="btn small save-zone-btn">Save</button></td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Add a zone</h3>
      <div class="inline-form">
        <div><label>Zone name</label><input type="text" id="nz-name" placeholder="e.g. 10-15km" /></div>
        <div><label>Base fee ₱</label><input type="number" id="nz-base" /></div>
        <div><label>Per-km rate ₱</label><input type="number" id="nz-rate" /></div>
        <div><label>Max km</label><input type="number" id="nz-max" placeholder="leave blank = no limit" /></div>
        <button class="btn primary" id="add-zone-btn">Add</button>
      </div>
    </div>
  `;
  root.querySelectorAll('.save-zone-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/delivery-zones/${tr.dataset.id}`, {
          method: 'PATCH',
          body: {
            zone_name: tr.querySelector('.z-name').value,
            base_fee: Number(tr.querySelector('.z-base').value),
            per_km_rate: Number(tr.querySelector('.z-rate').value),
            max_km: tr.querySelector('.z-max').value ? Number(tr.querySelector('.z-max').value) : null,
          },
        });
        toast('Zone updated.', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  guardedClick('add-zone-btn', async () => {
    const zone_name = document.getElementById('nz-name').value;
    if (!zone_name) return toast('Zone name is required.', 'err');
    try {
      await api('/settings/delivery-zones', {
        method: 'POST',
        body: {
          zone_name,
          base_fee: Number(document.getElementById('nz-base').value) || 0,
          per_km_rate: Number(document.getElementById('nz-rate').value) || 0,
          max_km: document.getElementById('nz-max').value ? Number(document.getElementById('nz-max').value) : null,
        },
      });
      toast('Zone added.', 'ok');
      renderDeliveryZones(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function renderAddons(root) {
  const [addons, owners] = await Promise.all([api('/settings/addons/all'), getOwners()]);
  root.innerHTML = `
    <div class="panel">
      <h3>Add-ons</h3>
      <p class="hint">Disabling an add-on hides it from the customer booking form's "Add-ons (optional)" list immediately - it can't be added to new quotes or bookings until re-enabled. Bookings already made with it are unaffected.</p>
      ${table(['Name', 'Rate', 'Owner', 'Status', ''], addons, (a) => `
        <tr class="${a.is_active === false ? 'row-inactive' : ''}" data-id="${a.id}">
          <td>${esc(a.name)}</td>
          <td class="money">${money(a.rate)}</td>
          <td>${esc(owners.find((o) => o.id === a.owner_id)?.name || '-')}</td>
          <td>${badge(a.is_active === false ? 'Disabled' : 'Available', a.is_active === false ? 'risk-blocked' : 'risk-none')}</td>
          <td><button class="btn small toggle-addon-btn" data-active="${a.is_active !== false}">${a.is_active === false ? 'Enable' : 'Disable'}</button></td>
        </tr>`)}
    </div>
    <div class="panel">
      <h3>Add a new add-on</h3>
      <div class="inline-form">
        <div><label>Name</label><input type="text" id="addon-name" placeholder="e.g. Linens" /></div>
        <div><label>Rate ₱</label><input type="number" id="addon-rate" /></div>
        <div><label>Owner</label><select id="addon-owner"><option value="">- none / business -</option>${owners.map((o) => `<option value="${o.id}">${esc(o.name)}</option>`).join('')}</select></div>
        <button class="btn primary" id="add-addon-btn">Add</button>
      </div>
    </div>
  `;
  root.querySelectorAll('.toggle-addon-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/addons/${tr.dataset.id}`, {
          method: 'PATCH',
          body: { is_active: btn.dataset.active !== 'true' },
        });
        renderAddons(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
  guardedClick('add-addon-btn', async () => {
    const name = document.getElementById('addon-name').value;
    if (!name) return toast('Name is required.', 'err');
    try {
      await api('/settings/addons', {
        method: 'POST',
        body: { name, rate: Number(document.getElementById('addon-rate').value) || 0, owner_id: Number(document.getElementById('addon-owner').value) || null },
      });
      toast('Add-on created.', 'ok');
      renderAddons(root);
    } catch (err) { toast(err.message, 'err'); }
  });
}

// ============================================================
// ACCOUNTS - enable/disable login access for admin/owner/staff/customer
// accounts, and create new ones. Section L: "enable/disable the users."
// ============================================================

const ROLE_LABELS = { admin: 'Admin', superadmin: 'Superadmin', owner: 'Owner', delivery_staff: 'Delivery Staff', customer: 'Customer' };

async function viewAccounts(root) {
  root.innerHTML = `<div class="empty">Loading…</div>`;
  const [users, owners, staffList, customersList, twoFactorStatus] = await Promise.all([
    api('/auth/users'), getOwners(), getStaffList(), getCustomersList(), api('/auth/2fa/status').catch(() => ({ enabled: false })),
  ]);
  const linkedCustomerIds = new Set(users.filter((u) => u.linked_customer_id).map((u) => u.linked_customer_id));
  const unlinkedCustomers = customersList.filter((c) => !linkedCustomerIds.has(c.id));

  root.innerHTML = `
    <div class="panel">
      <h3>Admin two-factor authentication</h3>
      <p class="hint">Use an authenticator app for an additional code when signing in to this admin account.</p>
      <div class="kv"><span class="k">Status</span><span class="v">${twoFactorStatus.enabled ? badge('Enabled', 'status-confirmed') : badge('Not enabled', 'risk-watch')}</span></div>
      <div class="action-row">
        ${twoFactorStatus.enabled
          ? '<button class="btn danger" id="disable-2fa-btn">Disable 2FA</button>'
          : '<button class="btn primary" id="setup-2fa-btn">Set up authenticator</button>'}
      </div>
      <div id="two-factor-setup-result"></div>
    </div>
    <div class="panel">
      <h3>Create an account</h3>
      <p class="hint">Every login (admin, owner, delivery staff) is created here. Customers self-register on the booking site, but you can also create one manually.</p>
      <div class="inline-form">
        <div><label>Role</label>
          <select id="new-user-role">
            <option value="admin">Admin</option>
            <option value="superadmin">Superadmin</option>
            <option value="owner">Owner</option>
            <option value="delivery_staff">Delivery Staff</option>
            <option value="customer">Customer</option>
          </select>
        </div>
        <div id="new-user-linked-wrap"><label>Linked profile</label><select id="new-user-linked"></select></div>
        <div><label>Email</label><input type="email" id="new-user-email" /></div>
        <div><label>Password</label><input type="password" id="new-user-password" placeholder="min. 8 characters" /></div>
        <button class="btn primary" id="create-user-btn">Create account</button>
      </div>
    </div>
    <div class="panel">
      <h3>All accounts</h3>
      <p class="hint">Disabling an account blocks their next login immediately and logs them out of any active session. It does not delete their data - re-enable any time. Deleting an account is permanent: it can't be re-enabled afterward, though their booking/earnings history is kept for records.</p>
      ${table(['', 'Role', 'Linked to', 'Email', 'Status', ''], users, (u) => `
        <tr data-id="${u.id}" class="${u.is_active ? '' : 'row-inactive'}">
          <td>${avatarHtml(u.profile_picture_url, u.linked_name || u.email, 'sm')}</td>
          <td>${esc(ROLE_LABELS[u.role] || u.role)}</td>
          <td>${esc(u.linked_name || '-')}</td>
          <td>${esc(u.email)}</td>
          <td>${u.is_active ? badge('Active', 'status-confirmed') : badge('Disabled', 'status-rejected')}</td>
          <td>${u.role === 'admin' && u.id === state.user.id
            ? `<span class="hint">This is you</span>`
            : `<button class="btn small toggle-user-btn">${u.is_active ? 'Disable' : 'Enable'}</button>
               <button class="btn small danger delete-user-btn">Delete</button>`}</td>
        </tr>`)}
    </div>
  `;

  document.getElementById('setup-2fa-btn')?.addEventListener('click', async () => {
    try {
      const setup = await api('/auth/2fa/setup', { method: 'POST', body: {} });
      document.getElementById('two-factor-setup-result').innerHTML = `
        <p class="hint">Add this secret to your authenticator app, then enter the generated six-digit code to confirm.</p>
        <div id="two-factor-qr" style="margin:10px 0;"></div>
        <label>Secret</label><input value="${esc(setup.secret)}" readonly />
        <label>Confirmation code</label><input id="two-factor-enable-code" inputmode="numeric" maxlength="6" />
        <button class="btn good" id="enable-2fa-btn">Enable 2FA</button>`;
      if (typeof window.qrcode === 'function') {
        const qr = window.qrcode(0, 'M');
        qr.addData(setup.otpauth_uri);
        qr.make();
        document.getElementById('two-factor-qr').innerHTML = qr.createSvgTag(4, 8);
      }
      document.getElementById('enable-2fa-btn').addEventListener('click', async () => {
        try {
          await api('/auth/2fa/enable', { method: 'POST', body: { code: document.getElementById('two-factor-enable-code').value } });
          toast('Admin 2FA enabled.', 'ok');
          viewAccounts(root);
        } catch (err) { toast(err.message, 'err'); }
      });
    } catch (err) { toast(err.message, 'err'); }
  });
  document.getElementById('disable-2fa-btn')?.addEventListener('click', async () => {
    const code = prompt('Enter your current authenticator code to disable 2FA:');
    if (!code) return;
    try {
      await api('/auth/2fa/disable', { method: 'POST', body: { code } });
      toast('Admin 2FA disabled.', 'ok');
      viewAccounts(root);
    } catch (err) { toast(err.message, 'err'); }
  });

  function populateLinkedOptions() {
    const role = document.getElementById('new-user-role').value;
    const wrap = document.getElementById('new-user-linked-wrap');
    const select = document.getElementById('new-user-linked');
    if (role === 'admin') {
      wrap.style.display = 'none';
      select.innerHTML = '';
      return;
    }
    wrap.style.display = '';
    if (role === 'owner') {
      select.innerHTML = owners.map((o) => `<option value="${o.id}">${esc(o.name)}${o.is_active === false ? ' (removed)' : ''}</option>`).join('') || '<option value="">No owners yet - add one under Earnings first</option>';
    } else if (role === 'delivery_staff') {
      select.innerHTML = staffList.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('') || '<option value="">No staff yet - add one under Delivery Staff first</option>';
    } else {
      // Customer accounts must link to an existing customer record - only
      // offer ones that don't already have a login (avoids a duplicate,
      // and matches what the server actually enforces on POST /auth/users).
      select.innerHTML = unlinkedCustomers.map((c) => `<option value="${c.id}">${esc(c.name)} (${esc(c.email || c.contact_number || 'no contact on file')})</option>`).join('') || '<option value="">No customers without a login yet - they usually self-register instead</option>';
    }
  }
  document.getElementById('new-user-role').addEventListener('change', populateLinkedOptions);
  populateLinkedOptions();

  guardedClick('create-user-btn', async () => {
    const role = document.getElementById('new-user-role').value;
    const email = document.getElementById('new-user-email').value.trim();
    const password = document.getElementById('new-user-password').value;
    if (!email || !password) { toast('Email and password are required.', 'err'); return; }

    const body = { role, email, password };
    const linkedVal = document.getElementById('new-user-linked').value;
    if (role === 'owner') body.linked_owner_id = Number(linkedVal) || null;
    if (role === 'delivery_staff') body.linked_staff_id = Number(linkedVal) || null;
    if (role === 'customer') {
      if (!linkedVal) { toast('Pick a customer to link this login to - customer accounts must be tied to an existing customer record.', 'err'); return; }
      body.linked_customer_id = Number(linkedVal);
    }

    try {
      await api('/auth/users', { method: 'POST', body });
      toast('Account created.', 'ok');
      state.cache.customers = null;
      viewAccounts(root);
    } catch (err) { toast(err.message, 'err'); }
  }, 'Creating…');

  root.querySelectorAll('.toggle-user-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      const isCurrentlyActive = !tr.classList.contains('row-inactive');
      if (isCurrentlyActive && !confirm('Disable this account? They will be logged out immediately and unable to log back in until re-enabled.')) return;
      try {
        await api(`/auth/users/${tr.dataset.id}/status`, { method: 'PATCH', body: { is_active: !isCurrentlyActive } });
        toast(isCurrentlyActive ? 'Account disabled.' : 'Account enabled.', 'ok');
        viewAccounts(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });

  root.querySelectorAll('.delete-user-btn').forEach((btn) => {
    const tr = btn.closest('tr');
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this account permanently? They will be logged out immediately and will never be able to log in again. This cannot be undone (their booking/earnings history is kept, just not the login itself).')) return;
      try {
        await api(`/auth/users/${tr.dataset.id}`, { method: 'DELETE' });
        toast('Account deleted.', 'ok');
        viewAccounts(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// ============================================================
// CHANGE REQUESTS
// ============================================================

async function viewChangeRequests(root, params = {}) {
  const activeTab = params.tab || 'pending';
  root.innerHTML = `
    <div class="tabs" id="cr-tabs">
      <button class="tab ${activeTab === 'pending' ? 'active' : ''}" data-tab="pending">Pending</button>
      <button class="tab ${activeTab === 'approved' ? 'active' : ''}" data-tab="approved">Approved</button>
      <button class="tab ${activeTab === 'rejected' ? 'active' : ''}" data-tab="rejected">Rejected</button>
      <button class="tab ${activeTab === '' ? 'active' : ''}" data-tab="">All</button>
    </div>
    <div id="cr-body"><div class="empty">Loading…</div></div>
  `;
  root.querySelectorAll('#cr-tabs .tab').forEach((btn) =>
    btn.addEventListener('click', () => navigate('changerequests', { tab: btn.dataset.tab }))
  );
  await renderChangeRequests(document.getElementById('cr-body'), activeTab);
}

async function renderChangeRequests(root, status) {
  const rows = await api(status ? `/change-requests?status=${status}` : '/change-requests');
  if (!rows.length) { root.innerHTML = `<div class="empty">Nothing here yet.</div>`; return; }

  root.innerHTML = rows.map((cr) => `
    <div class="panel" data-cr-id="${cr.id}">
      <div class="kv">
        <span class="k">Booking</span><span class="v">#${cr.booking_id} - ${fmtDate(cr.event_date)} (${esc(cr.booking_status)})</span>
        <span class="k">Customer</span><span class="v">${esc(cr.customer_name)} ${cr.contact_number ? `· ${esc(cr.contact_number)}` : ''}</span>
        <span class="k">Requested</span><span class="v">${esc(cr.requested_changes)}</span>
        <span class="k">Submitted</span><span class="v">${fmtDate(cr.created_at)}</span>
        <span class="k">Status</span><span class="v">${badge(cr.status, `status-${cr.status}`)}</span>
        ${cr.admin_notes ? `<span class="k">Admin notes</span><span class="v">${esc(cr.admin_notes)}</span>` : ''}
      </div>
      ${cr.status === 'pending' ? `
        <div class="inline-form" style="margin-top:8px;">
          <div style="flex:2;"><label>Admin notes (optional)</label><input type="text" class="cr-notes" placeholder="e.g. moved to Sept 5, no extra charge" /></div>
          <button class="btn good small cr-approve-btn">Approve</button>
          <button class="btn danger small cr-reject-btn">Reject</button>
        </div>` : ''}
    </div>`).join('');

  root.querySelectorAll('[data-cr-id]').forEach((panel) => {
    const id = panel.dataset.crId;
    const notesInput = panel.querySelector('.cr-notes');
    panel.querySelector('.cr-approve-btn')?.addEventListener('click', () => resolveChangeRequest(id, 'approve', notesInput.value));
    panel.querySelector('.cr-reject-btn')?.addEventListener('click', () => resolveChangeRequest(id, 'reject', notesInput.value));
  });
}

async function resolveChangeRequest(id, decision, admin_notes) {
  try {
    await api(`/change-requests/${id}`, { method: 'PATCH', body: { decision, admin_notes: admin_notes || null } });
    toast(`Change request ${decision === 'approve' ? 'approved' : 'rejected'}.`, 'ok');
    refreshSidebarCounts();
    reRenderCurrentView();
  } catch (err) { toast(err.message, 'err'); }
}

// ============================================================
// REVIEWS
// ============================================================

async function viewReviews(root) {
  root.innerHTML = `<div class="empty">Loading…</div>`;
  const reviews = await api('/loyalty/reviews/admin');
  if (!reviews.length) { root.innerHTML = `<div class="empty">No reviews yet.</div>`; return; }

  root.innerHTML = reviews.map((r) => `
    <div class="panel" data-review-id="${r.id}">
      <div class="kv">
        <span class="k">Booking</span><span class="v">#${r.booking_id} - ${fmtDate(r.event_date)}</span>
        <span class="k">Customer</span><span class="v">${esc(r.customer_name)}</span>
        <span class="k">Rating</span><span class="v">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</span>
        <span class="k">Comment</span><span class="v">${esc(r.comment || '-')}</span>
        <span class="k">Status</span><span class="v">${r.is_published ? badge('Published', 'risk-none') : badge('Unpublished', 'risk-blocked')}</span>
        <span class="k">Submitted</span><span class="v">${fmtDate(r.created_at)}</span>
      </div>
      <div class="inline-form" style="margin-top:8px;">
        <div style="flex:2;"><label>Public reply (optional)</label><input type="text" class="review-response" value="${esc(r.admin_response || '')}" /></div>
        <button class="btn small review-save-btn">Save reply</button>
        <button class="btn small review-toggle-btn">${r.is_published ? 'Unpublish' : 'Publish'}</button>
      </div>
    </div>`).join('');

  root.querySelectorAll('[data-review-id]').forEach((panel) => {
    const id = panel.dataset.reviewId;
    panel.querySelector('.review-save-btn').addEventListener('click', async () => {
      try {
        await api(`/loyalty/reviews/${id}`, { method: 'PATCH', body: { admin_response: panel.querySelector('.review-response').value } });
        toast('Reply saved.', 'ok');
      } catch (err) { toast(err.message, 'err'); }
    });
    panel.querySelector('.review-toggle-btn').addEventListener('click', async () => {
      const currentlyPublished = panel.querySelector('.review-toggle-btn').textContent.trim() === 'Unpublish';
      try {
        await api(`/loyalty/reviews/${id}`, { method: 'PATCH', body: { is_published: !currentlyPublished } });
        toast(currentlyPublished ? 'Review unpublished.' : 'Review published.', 'ok');
        refreshSidebarCounts();
        viewReviews(root);
      } catch (err) { toast(err.message, 'err'); }
    });
  });
}

// ============================================================
// Router
// ============================================================

const VIEWS = {
  dashboard: viewDashboard, bookings: viewBookings, inventory: viewInventory,
  customers: viewCustomers, staff: viewStaff, earnings: viewEarnings,
  expenses: viewExpenses, reports: viewReports, governance: viewGovernance, waitlist: viewWaitlist, audit: viewAuditLog, chat: viewChat, settings: viewSettings,
  accounts: viewAccounts,
  guestcount: viewGuestCountRules, seasonal: viewSeasonalPricing, blackout: viewBlackoutDates, packages: viewPackages,
  addons: viewAddons, zones: viewDeliveryZones, paymentqr: viewPaymentQr, location: viewShopLocation,
  changerequests: viewChangeRequests, reviews: viewReviews, routes: viewDeliveryRoutes,
};
const TITLES = {
  dashboard: ['Dashboard', "Today's manifest, at a glance"],
  bookings: ['Bookings', 'Review, approve, and manage every booking'],
  changerequests: ['Change Requests', 'Customer-requested changes to existing bookings'],
  reviews: ['Reviews', 'Moderate and reply to customer reviews'],
  inventory: ['Inventory', 'Item types, batches, and individual units'],
  customers: ['Customers', 'Profiles, history, and internal risk flags'],
  staff: ['Delivery Staff', 'Crew, schedules, and payouts'],
  earnings: ['Earnings', 'Per-owner splits and payout tracking'],
  expenses: ['Expenses', 'Repairs, fuel, and other bookkeeping'],
  reports: ['Reports', 'Revenue, retention, and profit at a glance'],
  governance: ['Governance', 'Superadmin controls, risk checks, and operational oversight'],
  waitlist: ['Waitlist', 'Customers waiting for stock to free up'],
  audit: ['Audit Log', 'Review every action taken across the business'],
  chat: ['Chat Inbox', 'All customer conversations'],
  settings: ['Terms & Deposits', 'Deposit %, damage deposit, rental window, and cancellation policy'],
  accounts: ['Accounts', 'Create accounts and enable/disable login access'],
  guestcount: ['Guest-Count Rules', 'Suggested quantities per guest, by item type'],
  seasonal: ['Seasonal Pricing', 'Peak-date surcharges on item rental rates'],
  blackout: ['Blackout Dates', 'Dates closed to new bookings - maintenance, holidays, closures'],
  packages: ['Packages', 'Preset bundles that auto-fill the booking cart'],
  addons: ['Add-ons', 'Extras like tablecloths, skirting, and covers'],
  zones: ['Delivery Zones', 'Base fee and per-km rate by distance zone'],
  paymentqr: ['Payment QR', 'GCash/Maya QR codes shown on quotations and receipts'],
  location: ['Shop Location', 'Home base used for delivery distance calculations'],
  routes: ['Delivery Routes', 'Assign and optimize each driver\u2019s stop order for the day'],
};

let lastParams = {};
function navigate(view, params = {}) {
  state.view = view;
  lastParams = params;
  document.querySelectorAll('.side-link').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const [title, sub] = TITLES[view];
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-sub').textContent = sub;
  const content = document.getElementById('content');
  content.innerHTML = `<div class="empty">Loading…</div>`;
  VIEWS[view](content, params).catch((err) => {
    content.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  });
}
function reRenderCurrentView() { navigate(state.view, lastParams); }

document.querySelectorAll('.side-link').forEach((btn) =>
  btn.addEventListener('click', () => navigate(btn.dataset.view, btn.dataset.tab ? { tab: btn.dataset.tab } : {}))
);

// ---------- Mobile nav drawer ----------
const shellEl = document.getElementById('app-shell');
function closeMobileNav() { shellEl.classList.remove('nav-open'); }
document.getElementById('menu-toggle')?.addEventListener('click', () => shellEl.classList.toggle('nav-open'));
document.getElementById('sidebar-backdrop')?.addEventListener('click', closeMobileNav);
document.querySelectorAll('.side-link').forEach((btn) => btn.addEventListener('click', closeMobileNav));

// ============================================================
// Auth wiring
// ============================================================

const loginScreen = document.getElementById('login-screen');
const appShell = document.getElementById('app-shell');

function showApp() {
  loginScreen.classList.add('hidden');
  appShell.classList.remove('hidden');
  document.getElementById('whoami').textContent = state.user.email;
  renderWhoamiAvatar();
  connectSocket();
  navigate('dashboard');
  refreshSidebarCounts();
}

function renderWhoamiAvatar() {
  document.getElementById('whoami-avatar').innerHTML = avatarHtml(state.user.profile_picture_url, state.user.email, 'sm');
}
document.getElementById('whoami-row')?.addEventListener('click', openMyProfileDrawer);

// "My profile" - lets the signed-in admin (or any role using this shell)
// upload/replace/remove their own avatar. Reuses the same drawer used for
// booking/customer/staff detail views elsewhere in this file.
function openMyProfileDrawer() {
  openDrawer(`
    <h2>My profile</h2>
    <p class="hint">Signed in as ${esc(state.user.email)}.</p>
    <div class="profile-picture-editor">
      ${avatarHtml(state.user.profile_picture_url, state.user.email, 'lg')}
      <div class="profile-picture-actions">
        <input type="file" id="my-pic-input" accept="image/jpeg,image/png,image/webp" />
        <button type="button" class="btn primary" id="my-pic-upload-btn">Upload new picture</button>
        ${state.user.profile_picture_url ? `<button type="button" class="link-btn" id="my-pic-remove-btn">Remove picture</button>` : ''}
      </div>
    </div>
    <div id="my-pic-status" class="hint"></div>
  `);

  document.getElementById('my-pic-upload-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('my-pic-status');
    const fileInput = document.getElementById('my-pic-input');
    const file = fileInput.files[0];
    if (!file) { statusEl.textContent = 'Choose a photo file first.'; return; }
    statusEl.textContent = 'Uploading…';
    try {
      const formData = new FormData();
      formData.append('image', file);
      const res = await fetch('/auth/me/profile-picture', {
        method: 'POST',
        headers: { ...authHeaders() },
        body: formData,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({ error: res.statusText }));
        throw new Error(err.error || 'Upload failed');
      }
      const { profile_picture_url } = await res.json();
      state.user = { ...state.user, profile_picture_url };
      localStorage.setItem('admin_user', JSON.stringify(state.user));
      renderWhoamiAvatar();
      toast('Profile picture updated.', 'ok');
      openMyProfileDrawer();
    } catch (err) {
      statusEl.textContent = err.message || 'Could not upload your picture - please try again.';
    }
  });

  document.getElementById('my-pic-remove-btn')?.addEventListener('click', async () => {
    try {
      await api('/auth/me/profile-picture', { method: 'DELETE' });
      state.user = { ...state.user, profile_picture_url: null };
      localStorage.setItem('admin_user', JSON.stringify(state.user));
      renderWhoamiAvatar();
      openMyProfileDrawer();
    } catch (err) {
      toast(err.message || 'Could not remove your picture.', 'err');
    }
  });
}
function showLogin(message) {
  appShell.classList.add('hidden');
  loginScreen.classList.remove('hidden');
  document.getElementById('login-error').textContent = message || '';
}

// Maps a login response's role to where that role's dashboard actually lives,
// and which localStorage prefix that portal reads its session from (see the
// matching state.accessToken lines near the top of app.js/admin.js/owner.js/
// delivery.js). Used so that logging in from ANY of the 4 portal pages lands
// you on the correct dashboard automatically, instead of showing "wrong
// portal" and making you navigate there and log in again.
function routeForRole(role) {
  return {
    customer: { path: '/', prefix: '' },
    owner: { path: '/owner', prefix: 'owner_' },
    admin: { path: '/admin', prefix: 'admin_' },
    superadmin: { path: '/admin', prefix: 'admin_' },
    delivery_staff: { path: '/delivery', prefix: 'delivery_' },
  }[role];
}
function redirectToRolePortal(data) {
  const route = routeForRole(data.user.role);
  if (!route) return;
  const prefix = route.prefix;
  localStorage.setItem(`${prefix}accessToken`, data.accessToken);
  localStorage.setItem(`${prefix}refreshToken`, data.refreshToken);
  localStorage.setItem(`${prefix}user`, JSON.stringify(data.user));
  window.location.href = route.path;
}

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  try {
    const data = await api('/auth/login', { method: 'POST', body: { email, password } });
    if (data.requiresTwoFactor) {
      twoFactorChallengeToken = data.challengeToken;
      document.getElementById('login-form').classList.add('hidden');
      document.getElementById('forgot-form').classList.add('hidden');
      document.getElementById('two-factor-form').classList.remove('hidden');
      document.getElementById('two-factor-code').focus();
      return;
    }
    if (!['admin', 'superadmin'].includes(data.user.role)) {
      redirectToRolePortal(data);
      return;
    }
    setSession(data);
    showApp();
  } catch (err) {
    showLogin(err.message);
  }
});

document.getElementById('two-factor-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errorEl = document.getElementById('two-factor-error');
  errorEl.textContent = '';
  try {
    const data = await api('/auth/login/2fa', {
      method: 'POST',
      body: { challengeToken: twoFactorChallengeToken, code: document.getElementById('two-factor-code').value },
    });
    twoFactorChallengeToken = null;
    setSession(data);
    showApp();
  } catch (err) {
    errorEl.textContent = err.message;
  }
});

document.getElementById('cancel-two-factor').addEventListener('click', () => {
  twoFactorChallengeToken = null;
  document.getElementById('two-factor-form').classList.add('hidden');
  document.getElementById('login-form').classList.remove('hidden');
  document.getElementById('two-factor-code').value = '';
});

// ---------- Show/hide password ----------
document.querySelectorAll('.password-toggle-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = document.getElementById(btn.dataset.target);
    const nowShowing = input.type === 'password';
    input.type = nowShowing ? 'text' : 'password';
    btn.innerHTML = nowShowing ? '&#128584;' : '&#128065;';
    btn.setAttribute('aria-label', nowShowing ? 'Hide password' : 'Show password');
  });
});

// ---------- Forgot password ----------
const adminLoginForm = document.getElementById('login-form');
const adminForgotForm = document.getElementById('forgot-form');
const adminForgotError = document.getElementById('forgot-error');
const adminForgotSuccess = document.getElementById('forgot-success');

document.getElementById('show-forgot').addEventListener('click', () => {
  adminLoginForm.classList.add('hidden');
  adminForgotForm.classList.remove('hidden');
  adminForgotError.textContent = '';
  adminForgotSuccess.classList.add('hidden');
});
document.getElementById('show-login').addEventListener('click', () => {
  adminForgotForm.classList.add('hidden');
  adminLoginForm.classList.remove('hidden');
});

adminForgotForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('forgot-email').value;
  adminForgotError.textContent = '';
  adminForgotSuccess.classList.add('hidden');
  try {
    const data = await api('/auth/forgot-password', { method: 'POST', body: { email } });
    adminForgotSuccess.textContent = data.message;
    adminForgotSuccess.classList.remove('hidden');
    adminForgotForm.querySelector('button[type="submit"]').disabled = true;
  } catch (err) {
    adminForgotError.textContent = err.message;
  }
});

guardedClick('logout-btn', async () => {
  try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
  state.socket?.disconnect();
  clearSession();
  showLogin();
}, 'Logging out…');

async function refreshSidebarCounts() {
  try {
    const [bookings, chatInbox, changeRequests, reviews] = await Promise.all([
      getAllBookings(true),
      api('/chat').catch(() => []),
      api('/change-requests?status=pending').catch(() => []),
      api('/loyalty/reviews/admin').catch(() => []),
    ]);
    const pendingCount = bookings.filter((b) => b.status === 'pending_review').length;
    const unread = chatInbox.reduce((s, t) => s + Number(t.unread_count || 0), 0);
    const pendingChangeRequests = changeRequests.length;
    const unmoderatedReviews = reviews.filter((r) => r.is_published && r.moderated_at == null).length;
    const bEl = document.getElementById('count-bookings');
    const cEl = document.getElementById('count-chat');
    const crEl = document.getElementById('count-changerequests');
    const rEl = document.getElementById('count-reviews');
    bEl.textContent = pendingCount; bEl.classList.toggle('hidden', !pendingCount);
    cEl.textContent = unread; cEl.classList.toggle('hidden', !unread);
    if (crEl) { crEl.textContent = pendingChangeRequests; crEl.classList.toggle('hidden', !pendingChangeRequests); }
    if (rEl) { rEl.textContent = unmoderatedReviews; rEl.classList.toggle('hidden', !unmoderatedReviews); }
  } catch {}
}

// ---------- Real-time ----------

function connectSocket() {
  if (!state.accessToken) return;
  if (state.socket) state.socket.disconnect();
  state.socket = io({ auth: { token: state.accessToken } });

  state.socket.on('connect_error', (err) => {
    if (!/auth|token|expired|invalid/i.test(err.message || '')) return;
    if (authFailureHandled) return;
    authFailureHandled = true;
    clearSession();
    showLogin('Your session expired - please log in again.');
  });

  state.socket.on('new_booking_request', () => { toast('New booking request received.'); invalidateBookings(); refreshSidebarCounts(); if (state.view === 'bookings' || state.view === 'dashboard') reRenderCurrentView(); });
  state.socket.on('booking_updated', () => { invalidateBookings(); refreshSidebarCounts(); if (state.view === 'bookings' || state.view === 'dashboard') reRenderCurrentView(); });
  state.socket.on('new_change_request', () => { toast('New change request received.'); refreshSidebarCounts(); if (state.view === 'changerequests') reRenderCurrentView(); });
  state.socket.on('change_request_updated', () => { refreshSidebarCounts(); if (state.view === 'changerequests') reRenderCurrentView(); });
  state.socket.on('new_review', () => { toast('New review received.'); refreshSidebarCounts(); if (state.view === 'reviews') reRenderCurrentView(); });
  state.socket.on('new_chat_message', () => { refreshSidebarCounts(); if (state.view === 'chat') loadChatThreads(); });
  state.socket.on('chat_message', (msg) => {
    if (state.view === 'chat' && activeChatCustomerId === msg.customer_id) {
      const list = document.getElementById('chat-msg-list');
      if (list) { list.insertAdjacentHTML('beforeend', chatMsgLine(msg)); list.scrollTop = list.scrollHeight; }
    }
  });
  state.socket.on('job_status_changed', () => { if (state.view === 'bookings') reRenderCurrentView(); });
}

// ---------- Auto-logout after inactivity ----------
// Admin has access to every customer's data and account controls (including
// the account-deletion feature above), so this uses the shortest timeout of
// the 4 portals - 15 minutes idle, with a 1-minute warning first.

async function logoutDueToInactivity() {
  try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
  state.socket?.disconnect();
  clearSession();
  showLogin('You were logged out after 15 minutes of inactivity.');
}

startIdleLogout({
  timeoutMs: 15 * 60 * 1000,
  warnBeforeMs: 60 * 1000,
  isActive: () => !!state.accessToken,
  onWarn: () => toast("You'll be logged out in a minute due to inactivity - move the mouse or press a key to stay signed in.", ''),
  onTimeout: logoutDueToInactivity,
});

// ---------- Init ----------

async function restoreSession() {
  if (state.accessToken && ['admin', 'superadmin'].includes(state.user?.role)) {
    try {
      const user = await api('/auth/me');
      state.user = user;
      localStorage.setItem('admin_user', JSON.stringify(user));
      showApp();
    } catch {
      showLogin('Your session expired - please log in again.');
    }
    return;
  }
  if (state.accessToken && state.user) {
    // A session exists but it's for a different role (e.g. this browser was
    // last logged in as Owner) - send them to the right dashboard instead of
    // just showing this portal's login screen.
    redirectToRolePortal({ accessToken: state.accessToken, refreshToken: state.refreshToken, user: state.user });
    return;
  }
  showLogin();
}

restoreSession();