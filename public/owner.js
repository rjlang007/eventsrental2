// ============================================================
// Owner (Mother/Wife) Portal — Master Prompt Section M "Owner" sitemap:
//   1. Dashboard — items rented this week, total earned
//   2. My Inventory — their batches only, add new batch
//   3. My Earnings — per-transaction breakdown, payout history
// Plus a Profile screen (Section K.4 "Manage own profile").
// Vanilla JS, no build step — same pattern as public/admin.js, but its
// own localStorage keys so an owner session never collides with an
// admin or customer session open in another tab.
// ============================================================

const state = {
  accessToken: localStorage.getItem('owner_accessToken') || null,
  refreshToken: localStorage.getItem('owner_refreshToken') || null,
  user: JSON.parse(localStorage.getItem('owner_user') || 'null'),
  view: 'dashboard',
  cache: { itemTypes: null, owner: null },
};

function authHeaders() {
  return state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {};
}

// See admin.js/app.js for the full explanation: access tokens expire after
// 15 minutes, so silently swap in a fresh one via the refresh token instead
// of forcing a repeat login every time it expires.
async function tryRefreshAccessToken() {
  if (!state.refreshToken) return false;
  try {
    const res = await fetch('/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: state.refreshToken }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    state.accessToken = data.accessToken;
    localStorage.setItem('owner_accessToken', data.accessToken);
    return true;
  } catch {
    return false;
  }
}

async function api(path, opts = {}) {
  const isFormData = opts.body instanceof FormData;
  const doFetch = () => fetch(path, {
    ...opts,
    headers: { ...(isFormData ? {} : { 'Content-Type': 'application/json' }), ...authHeaders(), ...(opts.headers || {}) },
    body: isFormData ? opts.body : opts.body ? JSON.stringify(opts.body) : undefined,
  });

  let res = await doFetch();

  if (res.status === 401 && (await tryRefreshAccessToken())) {
    res = await doFetch();
  }

  if (!res.ok) {
    if (res.status === 401) goToLogin();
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
  localStorage.setItem('owner_accessToken', data.accessToken);
  localStorage.setItem('owner_refreshToken', data.refreshToken);
  localStorage.setItem('owner_user', JSON.stringify(data.user));
}
function clearSession() {
  state.accessToken = state.refreshToken = state.user = null;
  localStorage.removeItem('owner_accessToken');
  localStorage.removeItem('owner_refreshToken');
  localStorage.removeItem('owner_user');
}

// ---------- Small helpers ----------

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}
function money(n) {
  if (n == null) return '—';
  const num = Number(n);
  return `₱${num.toLocaleString('en-PH', { maximumFractionDigits: 2 })}`;
}
function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' });
}
function badge(text, cls) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}
function statusBadge(status) {
  return badge(String(status).replace('_', ' '), `status-${status}`);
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
// Disables a form's submit button (with a busy label) while its submit
// handler is in flight, so a double-tap on a slow connection can't create
// the same batch/record twice or fire the same update request twice.
function guardedSubmit(formId, handler, busyLabel = 'Saving…') {
  const form = document.getElementById(formId);
  if (!form) return;
  const btn = form.querySelector('button[type="submit"]');
  form.addEventListener('submit', async (e) => {
    if (btn && btn.disabled) return;
    const idleLabel = btn ? btn.textContent : null;
    if (btn) { btn.disabled = true; btn.textContent = busyLabel; }
    try {
      await handler(e);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = idleLabel; }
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

// Monday-start week window containing `date` (defaults to today).
function currentWeekRange(date = new Date()) {
  const d = new Date(date);
  const day = (d.getDay() + 6) % 7; // 0 = Monday
  const monday = new Date(d);
  monday.setDate(d.getDate() - day);
  monday.setHours(0, 0, 0, 0);
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  sunday.setHours(23, 59, 59, 999);
  return { start: monday, end: sunday };
}

async function getItemTypes() {
  if (!state.cache.itemTypes) state.cache.itemTypes = await api('/inventory/item-types');
  return state.cache.itemTypes;
}
function myOwnerId() {
  return state.user.linked_owner_id;
}

// ============================================================
// DASHBOARD
// ============================================================

async function viewDashboard(root) {
  root.innerHTML = `<div class="empty">Opening the passbook…</div>`;

  const ownerId = myOwnerId();
  const [owner, earningsData] = await Promise.all([
    api(`/owners/${ownerId}`),
    api(`/owners/${ownerId}/earnings`),
  ]);

  const { transactions, totals } = earningsData;
  const { start, end } = currentWeekRange();
  const thisWeek = transactions.filter((t) => {
    const d = new Date(t.event_date);
    return d >= start && d <= end;
  });
  const weekEarned = thisWeek.reduce((sum, t) => sum + Number(t.net_amount || 0), 0);
  const recent = transactions.slice(0, 6);

  root.innerHTML = `
    <div class="stat-row">
      <div class="stat-card"><div class="label">Bookings this week</div><div class="value">${thisWeek.length}</div></div>
      <div class="stat-card"><div class="label">Net earned this week</div><div class="value good">${money(weekEarned)}</div></div>
      <div class="stat-card"><div class="label">Pending payout (all-time)</div><div class="value pending">${money(totals.pending_payout)}</div></div>
    </div>

    <div class="panel">
      <h3>Hello, ${esc(owner.name)}</h3>
      <p class="hint">Your investment share of the business is currently ${esc(owner.investment_percent)}%${owner.runs_business ? ' (plus the management fee for running the business)' : ''}. All-time net earned: <strong class="money good">${money(totals.total_net)}</strong>.</p>
    </div>

    <div class="panel">
      <h3>Recent transactions</h3>
      <p class="hint">Your last few bookings — see "My Earnings" for the full history.</p>
      ${
        recent.length
          ? recent
              .map(
                (t) => `<div class="passbook-line">
            <div class="pl-main">
              <div class="pl-title">Booking #${t.booking_id} — ${fmtDate(t.event_date)}</div>
              <div class="pl-sub">${statusBadge(t.booking_status)} ${payoutBadge(t.payout_status)}</div>
            </div>
            <div class="pl-figure money good">${money(t.net_amount)}</div>
          </div>`
              )
              .join('')
          : `<div class="empty">No transactions yet — once a booking with your items completes, it'll show up here.</div>`
      }
    </div>
  `;
}

// ============================================================
// MY INVENTORY
// ============================================================

async function viewInventory(root) {
  root.innerHTML = `<div class="empty">Loading your inventory…</div>`;
  const ownerId = myOwnerId();

  const [batches, units, itemTypes] = await Promise.all([
    api(`/inventory/batches?owner_id=${ownerId}`),
    api(`/inventory/units?owner_id=${ownerId}`),
    getItemTypes(),
  ]);

  const unitCounts = {};
  for (const u of units) {
    unitCounts[u.batch_id] = unitCounts[u.batch_id] || { available: 0, rented: 0, maintenance: 0, damaged: 0, retired: 0 };
    if (unitCounts[u.batch_id][u.status] != null) unitCounts[u.batch_id][u.status] += 1;
  }

  root.innerHTML = `
    <div class="panel">
      <h3>Add a new batch</h3>
      <p class="hint">New purchases become a batch under your name — trackable units are generated automatically.</p>
      <form id="batch-form" class="inline-form">
        <div>
          <label>Item type</label>
          <select id="b-item-type">${itemTypes.map((it) => `<option value="${it.id}">${esc(it.name)}</option>`).join('')}</select>
        </div>
        <div><label>Quantity</label><input type="number" id="b-quantity" min="1" required /></div>
        <div><label>Cost per unit (₱)</label><input type="number" id="b-cost" min="0" step="0.01" /></div>
        <div><label>Purchase date</label><input type="date" id="b-date" /></div>
        <div><button type="submit" class="btn primary">Add batch</button></div>
      </form>
    </div>

    <div class="panel">
      <h3>Your batches</h3>
      ${table(
        ['Item type', 'Qty', 'Cost/unit', 'Purchased', 'Available', 'Rented', 'Maintenance/Damaged'],
        batches,
        (b) => {
          const c = unitCounts[b.id] || { available: 0, rented: 0, maintenance: 0, damaged: 0 };
          return `<tr>
            <td>${esc(b.item_type_name)}</td>
            <td>${b.quantity}</td>
            <td class="money">${money(b.cost_per_unit)}</td>
            <td>${fmtDate(b.purchase_date)}</td>
            <td>${c.available}</td>
            <td>${c.rented}</td>
            <td>${c.maintenance + c.damaged}</td>
          </tr>`;
        }
      )}
    </div>
  `;

  guardedSubmit('batch-form', async (e) => {
    e.preventDefault();
    try {
      await api('/inventory/batches', {
        method: 'POST',
        body: {
          owner_id: ownerId,
          item_type_id: Number(document.getElementById('b-item-type').value),
          quantity: Number(document.getElementById('b-quantity').value),
          cost_per_unit: document.getElementById('b-cost').value ? Number(document.getElementById('b-cost').value) : null,
          purchase_date: document.getElementById('b-date').value || null,
        },
      });
      toast('Batch added.', 'ok');
      navigate('inventory');
    } catch (err) {
      toast(err.message, 'err');
    }
  }, 'Adding…');
}

// ============================================================
// MY EARNINGS
// ============================================================

async function viewEarnings(root) {
  root.innerHTML = `<div class="empty">Loading your earnings…</div>`;
  const ownerId = myOwnerId();
  const { transactions, totals } = await api(`/owners/${ownerId}/earnings`);

  const shareRows = transactions.filter((t) => t.entry_type !== 'personal_fee_income');
  const feeRows = transactions.filter((t) => t.entry_type === 'personal_fee_income');

  root.innerHTML = `
    <div class="stat-row">
      <div class="stat-card"><div class="label">Total net (all-time)</div><div class="value good">${money(totals.total_net)}</div></div>
      <div class="stat-card"><div class="label">— from your investment share</div><div class="value">${money(totals.total_investment_share)}</div></div>
      <div class="stat-card"><div class="label">— from late/cleaning fees (admin only)</div><div class="value">${money(totals.total_personal_fee_income)}</div></div>
      <div class="stat-card"><div class="label">Pending payout</div><div class="value pending">${money(totals.pending_payout)}</div></div>
    </div>

    <div class="panel">
      <h3>Investment share — shared profit pool</h3>
      <p class="hint">Each booking's revenue minus operational costs (delivery/labor/fuel/maintenance/travel) is the shared profit pool. The management fee comes off the top; what's left is split by investment %. The explanation column shows exactly how each number was calculated at the time — it won't change even if rates are updated later.</p>
      ${table(
        ['Booking', 'Date', 'Status', 'Order gross', 'Operational cost', 'Mgmt fee', 'Investment %', 'Investment share', 'Net', 'Payout', 'Explanation'],
        shareRows,
        (t) => `<tr>
          <td>#${t.booking_id}</td>
          <td>${fmtDate(t.event_date)}</td>
          <td>${statusBadge(t.booking_status)}</td>
          <td class="money">${money(t.order_gross)}</td>
          <td class="money bad">− ${money(t.operational_cost)}</td>
          <td class="money bad">${Number(t.management_fee_amount) > 0 ? '− ' + money(t.management_fee_amount) : '—'}</td>
          <td>${esc(t.investment_percent_used)}%</td>
          <td class="money">${money(t.investment_share_amount)}</td>
          <td class="money good">${money(t.net_amount)}</td>
          <td>${payoutBadge(t.payout_status)}</td>
          <td class="hint" style="max-width:320px;">${esc(t.explanation || '')}</td>
        </tr>`
      )}
    </div>

    ${feeRows.length ? `
    <div class="panel">
      <h3>Late/cleaning fee income — personal, not shared</h3>
      <p class="hint">These come from late returns and cleaning fees charged to customers. Per business policy, these are kept entirely as the admin's personal income (offsetting his own time/cost) rather than split with co-owners.</p>
      ${table(
        ['Booking', 'Date', 'Status', 'Net', 'Payout', 'Explanation'],
        feeRows,
        (t) => `<tr>
          <td>#${t.booking_id}</td>
          <td>${fmtDate(t.event_date)}</td>
          <td>${statusBadge(t.booking_status)}</td>
          <td class="money good">${money(t.net_amount)}</td>
          <td>${payoutBadge(t.payout_status)}</td>
          <td class="hint" style="max-width:320px;">${esc(t.explanation || '')}</td>
        </tr>`
      )}
    </div>` : ''}
  `;
}

// ============================================================
// PROFILE
// ============================================================

async function viewProfile(root) {
  root.innerHTML = `<div class="empty">Loading profile…</div>`;
  const ownerId = myOwnerId();
  const owner = await api(`/owners/${ownerId}`);

  root.innerHTML = `
    <div class="panel">
      <h3>Your details</h3>
      <p class="hint">Name and investment % are set by the admin. You can update your own contact info below.</p>
      <div class="kv"><div class="k">Name</div><div class="v">${esc(owner.name)}</div></div>
      <div class="kv"><div class="k">Investment %</div><div class="v">${esc(owner.investment_percent)}%</div></div>
      <hr class="divider" />
      <form id="profile-form">
        <label>Contact info</label>
        <textarea id="p-contact">${esc(owner.contact_info || '')}</textarea>
        <div class="action-row" style="margin-top:10px;">
          <button type="submit" class="btn primary">Save contact info</button>
        </div>
      </form>
    </div>

    <div class="panel">
      <h3>Change password</h3>
      <form id="password-form">
        <div class="form-row">
          <div><label>Current password</label><input type="password" id="p-current" required /></div>
          <div><label>New password (min. 8 characters)</label><input type="password" id="p-new" minlength="8" required /></div>
        </div>
        <div class="action-row" style="margin-top:10px;">
          <button type="submit" class="btn primary">Update password</button>
        </div>
      </form>
    </div>
  `;

  guardedSubmit('profile-form', async (e) => {
    e.preventDefault();
    try {
      await api(`/owners/${ownerId}`, { method: 'PATCH', body: { contact_info: document.getElementById('p-contact').value } });
      toast('Contact info updated.', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  }, 'Saving…');

  guardedSubmit('password-form', async (e) => {
    e.preventDefault();
    try {
      await api('/auth/password', {
        method: 'PATCH',
        body: { currentPassword: document.getElementById('p-current').value, newPassword: document.getElementById('p-new').value },
      });
      toast('Password updated. Please log in again next time with your new password.', 'ok');
      e.target.reset();
    } catch (err) {
      toast(err.message, 'err');
    }
  }, 'Updating…');
}

// ============================================================
// Navigation
// ============================================================

const VIEWS = { dashboard: viewDashboard, inventory: viewInventory, earnings: viewEarnings, profile: viewProfile };
const TITLES = {
  dashboard: ['Dashboard', 'This week at a glance'],
  inventory: ['My Inventory', 'Your batches and units only'],
  earnings: ['My Earnings', 'Per-transaction breakdown and payout history'],
  profile: ['Profile', 'Your contact info and password'],
};

function navigate(view) {
  state.view = view;
  document.querySelectorAll('.side-link').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const [title, sub] = TITLES[view];
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-sub').textContent = sub;
  const content = document.getElementById('content');
  content.innerHTML = `<div class="empty">Loading…</div>`;
  VIEWS[view](content).catch((err) => {
    content.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  });
}

document.querySelectorAll('.side-link').forEach((btn) => btn.addEventListener('click', () => navigate(btn.dataset.view)));

// ---------- Mobile nav drawer ----------
function closeMobileNav() { document.getElementById('app-shell').classList.remove('nav-open'); }
document.getElementById('menu-toggle')?.addEventListener('click', () => document.getElementById('app-shell').classList.toggle('nav-open'));
document.getElementById('sidebar-backdrop')?.addEventListener('click', closeMobileNav);
document.querySelectorAll('.side-link').forEach((btn) => btn.addEventListener('click', closeMobileNav));

// ============================================================
// Auth wiring
// ============================================================

const appShell = document.getElementById('app-shell');

function showApp() {
  appShell.classList.remove('hidden');
  document.getElementById('whoami').textContent = state.user.email;
  navigate('dashboard');
}
// This page no longer has its own login form — Owner accounts log in at
// the shared /staff-login page. Anything that used to call showLogin()
// here (no session, session expired, logged out) now sends the browser
// there instead.
function goToLogin() {
  clearSession();
  window.location.href = '/staff-login';
}

function routeForRole(role) {
  return {
    customer: { path: '/', prefix: '' },
    owner: { path: '/owner', prefix: 'owner_' },
    admin: { path: '/admin', prefix: 'admin_' },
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

document.getElementById('logout-btn').addEventListener('click', async () => {
  try {
    await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } });
  } catch {}
  goToLogin();
});

// ---------- Auto-logout after inactivity ----------

async function logoutDueToInactivity() {
  try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
  goToLogin();
}

startIdleLogout({
  timeoutMs: 20 * 60 * 1000,
  warnBeforeMs: 60 * 1000,
  isActive: () => !!state.accessToken,
  onWarn: () => toast("You'll be logged out in a minute due to inactivity — move the mouse or press a key to stay signed in.", ''),
  onTimeout: logoutDueToInactivity,
});

// ---------- Init ----------

if (state.accessToken && state.user?.role === 'owner') {
  showApp();
} else if (state.accessToken && state.user) {
  redirectToRolePortal({ accessToken: state.accessToken, refreshToken: state.refreshToken, user: state.user });
} else {
  goToLogin();
}
