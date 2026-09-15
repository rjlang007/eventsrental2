// Section H: Landing Page (Customer-Facing) — plain HTML/JS frontend talking
// to the Express API. No build step needed, per Section 2's "any frontend"
// allowance.
const API = ''; // same-origin
const ADMIN_PHONE_DISPLAY = '0975 - 448 - 1955';
const ADMIN_PHONE_TEL = '09754481955';

function adminCallLink(label = ADMIN_PHONE_DISPLAY) {
  return `<a class="admin-call-link phone-action-link" href="tel:${ADMIN_PHONE_TEL}" data-phone="${ADMIN_PHONE_TEL}" data-phone-display="${ADMIN_PHONE_DISPLAY}">📞 ${escapeHtml(label)}</a>`;
}

// PWA: register the service worker (public/sw.js) so the landing page is
// installable and the static shell (HTML/CSS/JS/icons) loads instantly —
// or at all — even on a bad connection. Kept as a plain external-file
// script (not an inline <script> in index.html) since the default helmet()
// CSP in server.js blocks inline scripts; this file is already same-origin
// and allowed. Fire-and-forget: a failure here must never block the app
// itself from loading.
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => {
      console.warn('Service worker registration failed:', err);
    });
  });
}

const state = {
  accessToken: localStorage.getItem('accessToken') || null,
  refreshToken: localStorage.getItem('refreshToken') || null,
  user: JSON.parse(localStorage.getItem('user') || 'null'),
  itemTypes: [],
  portalSession: null, // filled in below, once getPortalSession() exists
  dashboardTab: 'overview', // which sub-tab of the customer Account Dashboard is open
  savedDrafts: [],
  rebookDraft: null,
  layoutOrderDraft: null,
};

const layoutOrderParam = new URLSearchParams(window.location.search).get('layout-order');
if (layoutOrderParam === '1') {
  try {
    const rawLayoutOrder = localStorage.getItem('ld_order_draft_v1');
    state.layoutOrderDraft = rawLayoutOrder ? JSON.parse(rawLayoutOrder) : null;
  } catch { state.layoutOrderDraft = null; }
}

function authHeaders() {
  return state.accessToken ? { Authorization: `Bearer ${state.accessToken}` } : {};
}

// Maps a login response's role to where that role's dashboard actually lives,
// and which localStorage prefix that portal reads its session from. Used so
// logging in from ANY of the 4 portal pages lands you on the correct
// dashboard automatically instead of a "wrong portal" dead end.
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

// Detects a still-active Owner/Admin/Delivery session saved under that
// portal's own localStorage prefix (see redirectToRolePortal above). This
// page only ever reads the unprefixed keys for its own (customer) session,
// so someone who clicks "View site" from a portal while signed in looked,
// from here, like a logged-out visitor and got sent through the login form
// again. Checking the prefixed keys too lets this page recognise "I'm
// already signed in, just visiting the customer-facing page" instead.
const PORTALS = [
  { role: 'owner', label: 'the Owner Portal', path: '/owner', prefix: 'owner_' },
  { role: 'admin', label: 'the Admin Console', path: '/admin', prefix: 'admin_' },
  { role: 'delivery_staff', label: 'the Delivery Portal', path: '/delivery', prefix: 'delivery_' },
];
function getPortalSession() {
  for (const portal of PORTALS) {
    const token = localStorage.getItem(`${portal.prefix}accessToken`);
    const raw = localStorage.getItem(`${portal.prefix}user`);
    if (!token || !raw) continue;
    try {
      return { ...portal, user: JSON.parse(raw) };
    } catch { /* corrupt entry, ignore */ }
  }
  return null;
}
state.portalSession = getPortalSession();
function getCustomerId() {
  const customerId = Number(state.user?.linked_customer_id);
  return state.user?.role === 'customer' && Number.isInteger(customerId) && customerId > 0
    ? customerId
    : null;
}

function showCustomerAccountPrompt() {
  clearSession();
  app.innerHTML = '<div class="card"><p>Your customer account needs to be signed in again.</p></div>';
  renderAccountForm();
}

// See admin.js for the full explanation: access tokens expire after 15
// minutes, so silently swap in a fresh one via the refresh token instead of
// forcing a repeat login every time it expires.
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
    localStorage.setItem('accessToken', data.accessToken);
    return true;
  } catch {
    return false;
  }
}

// Fetches a printable HTML quotation/receipt from POST /quotation/receipt-html
// and opens it in a new tab, where the customer/admin can use the browser's
// Print -> Save as PDF. Used both for pre-booking "what would this cost"
// previews and for post-booking official receipts.
async function openQuotationDocument(payload) {
  try {
    const res = await fetch(API + '/quotation/receipt-html', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      toast(err.error || 'Could not generate the quotation right now.', 'error');
      return;
    }
    const html = await res.text();
    const blob = new Blob([html], { type: 'text/html' });
    const win = window.open(URL.createObjectURL(blob), '_blank');
    // That new document is loaded from a blob: URL, which inherits this
    // page's Content-Security-Policy — meaning NO script inside it (inline
    // or an external <script src>) is allowed to run, so the "Print / Save
    // as PDF" button can't wire up its own click handler from inside that
    // document. Instead, since window.open() hands us a direct reference to
    // that window, we attach the handler here, from this already-trusted
    // script — that's just DOM manipulation via a window reference, not a
    // script executing inside the blob document, so the CSP doesn't apply.
    if (win) {
      win.addEventListener('load', () => {
        win.document.getElementById('printBtn')?.addEventListener('click', () => win.print());
      });
    }
  } catch (err) {
    toast('Could not generate the quotation right now.', 'error');
  }
}

// Builds a quotation-breakdown object (same shape calculateQuotation()
// returns) directly from an already-saved booking's own stored numbers,
// instead of recalculating against current rates. This is what a receipt
// for a past booking SHOULD show — what was actually charged — and it
// sidesteps fields (delivery_zone_id/km) that bookings don't store.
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
  const doFetch = () => fetch(API + path, {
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
      clearSession();
      renderView('account');
    }
    const err = await res.json().catch(() => ({ error: res.statusText }));
    const thrown = new Error(err.error || 'Request failed');
    thrown.data = err; // full parsed error body, for callers that need more than the message (e.g. waitlist offers on a 409 stock shortfall)
    throw thrown;
  }
  if (res.status === 204) return null;
  return res.json();
}

function setSession({ accessToken, refreshToken, user }) {
  state.accessToken = accessToken;
  state.refreshToken = refreshToken;
  state.user = user;
  localStorage.setItem('accessToken', accessToken);
  localStorage.setItem('refreshToken', refreshToken);
  localStorage.setItem('user', JSON.stringify(user));
  connectSocket();
  syncAccountNavLabel();
  renderVerifyEmailBanner();
}

// If the customer came from "Log in to save" inside the Layout Designer
// (a guest sketching a floor plan who hit a save wall), send them straight
// back there instead of the ordering module — their draft is still sitting
// in that page's local autosave, waiting to be attached to the account.
function returnToLayoutDesigner() {
  try {
    if (localStorage.getItem('ld_return_after_login')) {
      localStorage.removeItem('ld_return_after_login');
      window.location.href = '/layout-designer.html';
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

function clearSession() {
  state.accessToken = state.refreshToken = state.user = null;
  cachedMyContactNumber = undefined;
  // Only clear this (customer) portal's own keys. localStorage.clear() used
  // to wipe EVERYTHING in localStorage for the origin, including any
  // owner_/admin_/delivery_ session someone had open in another tab (see
  // getPortalSession/PORTALS above) — so an expired customer session here
  // could silently log an admin out elsewhere on the same browser.
  localStorage.removeItem('accessToken');
  localStorage.removeItem('refreshToken');
  localStorage.removeItem('user');
  syncAccountNavLabel();
  renderVerifyEmailBanner();
}

// Shows a small, non-blocking reminder banner for a logged-in customer
// whose email isn't verified yet — visible on every screen (browsing,
// booking, dashboard) since booking submission is what actually requires
// it (see routes/bookings.js), not login. Hidden entirely for guests,
// verified customers, and non-customer roles.
function renderVerifyEmailBanner() {
  const banner = document.getElementById('verify-email-banner');
  if (!banner) return;
  const needsVerification = state.user && state.user.role === 'customer' && !state.user.email_verified;
  if (!needsVerification) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <span>Please verify your email (${escapeHtml(state.user.email)}) — you'll need to before you can submit a booking.</span>
    <button type="button" id="resend-verify-btn">Resend email</button>
  `;
  document.getElementById('resend-verify-btn').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const idleLabel = btn.textContent;
    btn.textContent = 'Sending…';
    try {
      await api('/auth/resend-verification', { method: 'POST', body: { email: state.user.email } });
      btn.textContent = 'Sent! Check your inbox';
    } catch (err) {
      btn.textContent = idleLabel;
      btn.disabled = false;
    }
  });
}

// Keeps the "Account"/"Dashboard" nav label in sync with who's signed in —
// a logged-in customer now has a real dashboard behind that tab, same as
// someone who's signed into another portal (see getPortalSession above).
function syncAccountNavLabel() {
  const btn = document.getElementById('nav-account');
  if (!btn) return;
  const hasDashboard = (state.user && state.user.role === 'customer') || (!state.user && state.portalSession);
  btn.textContent = hasDashboard ? 'Dashboard' : 'Account';
}

// ---------- Views ----------

const app = document.getElementById('app');

// Photo block for a catalog card: image_url is always the cover photo;
// `gallery` (from GET /inventory/item-types) is zero or more EXTRA photos.
// With extra photos, renders a swipeable carousel (cover + gallery, no
// duplicates) with prev/next arrows; otherwise falls back to the single
// cover photo, or the schematic icon if there's no photo at all.
function renderItemPhoto(it) {
  const photos = [it.image_url, ...(Array.isArray(it.gallery) ? it.gallery : [])].filter(Boolean);
  if (photos.length === 0) return itemIcon(it.name);
  if (photos.length === 1) {
    return `<img class="item-photo" src="${photos[0]}" alt="${escapeHtml(it.name)}" />`;
  }
  return `
    <div class="item-photo-carousel" data-item-id="${it.id}">
      <div class="item-photo-track">
        ${photos.map((src) => `<img class="item-photo" src="${src}" alt="${escapeHtml(it.name)}" />`).join('')}
      </div>
      <button type="button" class="carousel-arrow carousel-prev" aria-label="Previous photo">‹</button>
      <button type="button" class="carousel-arrow carousel-next" aria-label="Next photo">›</button>
    </div>`;
}

// Call once after any grid containing .item-photo-carousel elements is
// (re)rendered, to wire up the prev/next arrow buttons. Loops endlessly —
// pressing "next" on the last photo wraps back to the first (and vice
// versa for "prev") instead of dead-ending, like a carousel that never
// really "ends."
function initItemPhotoCarousels(container) {
  container.querySelectorAll('.item-photo-carousel').forEach((carousel) => {
    const track = carousel.querySelector('.item-photo-track');
    const photos = () => Array.from(track.querySelectorAll('.item-photo'));
    let index = 0;

    const goTo = (i) => {
      const n = photos().length;
      index = ((i % n) + n) % n; // wrap both directions
      const stepWidth = photos()[0].getBoundingClientRect().width;
      track.scrollTo({ left: index * stepWidth, behavior: 'smooth' });
    };

    carousel.querySelector('.carousel-prev').addEventListener('click', (e) => {
      e.stopPropagation();
      goTo(index - 1);
    });
    carousel.querySelector('.carousel-next').addEventListener('click', (e) => {
      e.stopPropagation();
      goTo(index + 1);
    });

    // Keep our tracked index in sync if the person swipes the track
    // directly on a touch device, so the arrows keep wrapping correctly
    // from wherever they left off.
    let scrollTimer;
    track.addEventListener('scroll', () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const stepWidth = photos()[0]?.getBoundingClientRect().width || 1;
        index = Math.round(track.scrollLeft / stepWidth);
      }, 120);
    });
  });
}

// Small flat line icons per item type — matched by keyword in the name,
// falling back to the table icon. Kept simple/schematic on purpose so they
// read clearly at card size, not literal illustrations.
function itemIcon(name) {
  const n = name.toLowerCase();
  if (n.includes('chair')) {
    return `<svg class="item-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M14 6h20a2 2 0 0 1 2 2v14a6 6 0 0 1-6 6H18a6 6 0 0 1-6-6V8a2 2 0 0 1 2-2z" stroke="currentColor" stroke-width="2.5"/>
      <path d="M18 28v12M30 28v12" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
      <path d="M14 14h20" stroke="currentColor" stroke-width="2"/>
    </svg>`;
  }
  if (n.includes('tent')) {
    return `<svg class="item-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M24 6 4 38h40L24 6z" fill="currentColor" opacity="0.12"/>
      <path d="M24 6 4 38h40L24 6z" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M24 6v32" stroke="currentColor" stroke-width="2"/>
      <path d="M4 38h40" stroke="currentColor" stroke-width="2.5"/>
    </svg>`;
  }
  // table (default)
  return `<svg class="item-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
    <ellipse cx="24" cy="14" rx="18" ry="6" fill="currentColor" opacity="0.12"/>
    <ellipse cx="24" cy="14" rx="18" ry="6" stroke="currentColor" stroke-width="2.5"/>
    <path d="M14 20l-4 20M34 20l4 20M24 20v20" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
  </svg>`;
}

// A warm, real photo replaces the old flat illustration — a set table
// under open sky reads as more welcoming and trustworthy at a glance
// than an abstract graphic.
const HERO_ART = `<img src="/images/hero-set-table.webp" alt="A table set for an outdoor celebration" loading="eager" />`;

// Plain-language, color-coded status pill — same idea as a fast-food order
// tracker ("Preparing" / "Ready" / "Picked up"), so a customer glancing at
// their bookings list instantly knows where things stand without reading.
const STATUS_META = {
  inquiry:        { label: 'Inquiry sent',   icon: '📝', cls: 'status-inquiry' },
  pending_review: { label: 'Under review',   icon: '⏳', cls: 'status-pending' },
  confirmed:      { label: 'Confirmed',      icon: '✅', cls: 'status-confirmed' },
  ongoing:        { label: 'Ongoing',        icon: '🚚', cls: 'status-ongoing' },
  completed:      { label: 'Completed',      icon: '🎉', cls: 'status-completed' },
  cancelled:      { label: 'Cancelled',      icon: '✕',  cls: 'status-cancelled' },
  rejected:       { label: 'Not approved',   icon: '✕',  cls: 'status-cancelled' },
};
function statusBadgeHtml(status) {
  const m = STATUS_META[status] || { label: status, icon: '•', cls: 'status-pending' };
  return `<span class="status-badge ${m.cls}"><span class="sb-icon">${m.icon}</span>${m.label}</span>`;
}

// --- Order timeline ------------------------------------------------------
// A plain-language step tracker so a customer always knows exactly where
// their order is and what happens next, without having to guess what a
// status word like "pending_review" means. Steps map onto the real
// lifecycle in utils/bookingStatus.js — this is a read-only view of it.
const TIMELINE_STEPS = [
  { key: 'submitted', label: 'Submitted' },
  { key: 'called', label: 'Call & confirm' },
  { key: 'paid', label: 'Payment' },
  { key: 'ongoing', label: b => (b.fulfillment_method === 'delivery' ? 'Out for delivery' : 'Ready for pickup') },
  { key: 'completed', label: 'Completed' },
];

function bookingTimelineHtml(b) {
  // Rejected/cancelled bookings get their own short, honest timeline
  // instead of a generic step tracker — no point implying steps 3-5 are
  // still coming when they aren't.
  if (b.status === 'rejected' || b.status === 'cancelled') {
    const label = b.status === 'rejected' ? 'Not approved' : 'Cancelled';
    return `
      <div class="order-timeline order-timeline-ended">
        <div class="ot-step ot-done"><span class="ot-dot">✓</span><span class="ot-label">Submitted</span></div>
        <div class="ot-connector ot-done"></div>
        <div class="ot-step ot-ended"><span class="ot-dot">✕</span><span class="ot-label">${label}</span></div>
      </div>`;
  }

  const called = !!b.call_confirmed_at || ['confirmed', 'ongoing', 'completed'].includes(b.status);
  const paid = b.payment_status === 'paid';
  const ongoing = ['ongoing', 'completed'].includes(b.status);
  const completed = b.status === 'completed';
  const doneFlags = { submitted: true, called, paid, ongoing, completed };

  // The step the customer is *currently* on — the first not-yet-done step.
  const currentKey = TIMELINE_STEPS.find(s => !doneFlags[s.key])?.key;

  return `
    <div class="order-timeline">
      ${TIMELINE_STEPS.map((s, i) => {
        const isDone = doneFlags[s.key];
        const isCurrent = s.key === currentKey;
        const label = typeof s.label === 'function' ? s.label(b) : s.label;
        const connector = i > 0 ? `<div class="ot-connector ${doneFlags[TIMELINE_STEPS[i - 1].key] ? 'ot-done' : ''}"></div>` : '';
        return `${connector}<div class="ot-step ${isDone ? 'ot-done' : ''} ${isCurrent ? 'ot-current' : ''}">
          <span class="ot-dot">${isDone ? '✓' : i + 1}</span>
          <span class="ot-label">${escapeHtml(label)}</span>
        </div>`;
      }).join('')}
    </div>`;
}

// Simple line icons for the event-type gallery — same restrained,
// schematic style as itemIcon() above, just a different subject.
const GALLERY_ICONS = {
  birthday: `<svg class="gallery-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M24 6c-3 3-3 6 0 8s3 5 0 8" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
    <rect x="10" y="22" width="28" height="18" rx="2" stroke="currentColor" stroke-width="2.2"/>
    <path d="M10 30h28M17 22v18M31 22v18" stroke="currentColor" stroke-width="1.6" opacity="0.6"/>
  </svg>`,
  wedding: `<svg class="gallery-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
    <circle cx="18" cy="24" r="10" stroke="currentColor" stroke-width="2.2"/>
    <circle cx="30" cy="24" r="10" stroke="currentColor" stroke-width="2.2"/>
  </svg>`,
  corporate: `<svg class="gallery-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
    <rect x="8" y="18" width="32" height="20" rx="2" stroke="currentColor" stroke-width="2.2"/>
    <path d="M18 18v-4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v4" stroke="currentColor" stroke-width="2.2"/>
    <path d="M8 27h32" stroke="currentColor" stroke-width="1.6" opacity="0.6"/>
  </svg>`,
  fiesta: `<svg class="gallery-icon" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M6 14c8 6 12 6 18 0M18 14c8 6 12 6 18 0M30 14c6 4 8 5 12 3" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
    <path d="M10 14v20M24 14v20M38 17v17" stroke="currentColor" stroke-width="2" opacity="0.7"/>
  </svg>`,
};

async function renderBrowse() {
  app.innerHTML = `
    <section class="hero">
      <div class="hero-copy">
        <span class="eyebrow">Polomolok, South Cotabato · same-week delivery</span>
        <h2>Short on chairs for your big day? Consider it <span class="accent">handled</span>.</h2>
        <p class="lede">We deliver sturdy tables and chairs, set them up before your guests arrive, and pick everything up once the celebration's done — so you can focus on hosting, not hauling furniture. Every request gets a real, personal review from us, never a faceless auto-confirm.</p>
        <div class="hero-actions">
          <button class="primary" id="hero-cta-book">Check dates &amp; book</button>
          <button class="secondary" id="hero-cta-how">How it works</button>
        </div>
        <p class="hero-reassure">✓ No account needed to browse &nbsp; ✓ 3 easy steps &nbsp; ✓ A real person reviews every request</p>
      </div>
      <div class="hero-art">${HERO_ART}</div>
    </section>

    <div class="stat-bar">
      <div class="stat"><span class="stat-num">4.9★</span><span class="stat-label">Average rating</span></div>
      <div class="stat"><span class="stat-num">300+</span><span class="stat-label">Events styled</span></div>
      <div class="stat"><span class="stat-num">24hr</span><span class="stat-label">Response time</span></div>
      <div class="stat"><span class="stat-num">100%</span><span class="stat-label">Hand-reviewed</span></div>
    </div>

    <div class="section-heading"><h2>What's available</h2></div>
    <div class="card">
      <label>Check availability for date</label>
      <input type="date" id="avail-date" value="${new Date().toISOString().slice(0,10)}" />
    </div>
    <div class="item-grid" id="item-grid">Loading…</div>

    <div id="browse-packages-section" class="hidden" style="margin-top:24px;">
      <h3 style="margin-bottom:2px;">📦 Ready-made packages</h3>
      <p class="muted" style="margin-top:0; margin-bottom:12px;">Prefer not to pick items one by one? These bundles are pre-built for common event sizes — pick one when you book and fine-tune the quantities from there.</p>
      <div id="browse-packages-grid" class="item-grid"></div>
    </div>

    <div class="section-heading"><h2>Availability calendar</h2></div>
    <p class="lede" style="margin-top:-10px;">Prefer to see a whole month at once? Pick an item below — the calendar always reflects real remaining stock, day by day, and only shows a date as free again once we've actually gotten those items back. No account needed to browse.</p>
    <div class="card">
      <label>Item</label>
      <select id="browse-avail-item">Loading…</select>
      ${monthCalendarSkeleton('browse-cal')}
    </div>

    <div class="section-heading" id="how-it-works"><h2>How it works</h2></div>
    <div class="how-it-works">
      <div class="step">
        <div class="step-icon">🗓️</div>
        <div class="step-num">Step 1</div>
        <h3>Pick your date &amp; items</h3>
        <p>Browse what's free for your date and add the tables and chairs you need — no account needed just to look.</p>
      </div>
      <div class="step">
        <div class="step-icon">👀</div>
        <div class="step-num">Step 2</div>
        <h3>We review &amp; confirm</h3>
        <p>A real person looks over every request — not an auto-confirm — so we can flag anything that needs a quick chat first.</p>
      </div>
      <div class="step">
        <div class="step-icon">🚚</div>
        <div class="step-num">Step 3</div>
        <h3>We deliver, set up &amp; pick up</h3>
        <p>Our crew brings everything, sets it up, and comes back for pickup after your event. You just host.</p>
      </div>
    </div>

    <div class="section-heading"><h2>Occasions we style</h2></div>
    <div class="gallery-grid">
      <div class="gallery-card" style="background-image:url('/images/occasions/birthday.jpg')">${GALLERY_ICONS.birthday}<span>Birthdays &amp; debuts</span></div>
      <div class="gallery-card" style="background-image:url('/images/occasions/wedding.webp')">${GALLERY_ICONS.wedding}<span>Weddings &amp; receptions</span></div>
      <div class="gallery-card" style="background-image:url('/images/occasions/corporate.jpg')">${GALLERY_ICONS.corporate}<span>Corporate &amp; company events</span></div>
      <div class="gallery-card" style="background-image:url('/images/occasions/fiesta.jpg')">${GALLERY_ICONS.fiesta}<span>Fiestas &amp; reunions</span></div>
    </div>

    <div class="section-heading"><h2>What hosts are saying</h2></div>
    <div class="testimonial-grid" id="testimonial-grid">
      <p class="muted">Loading reviews…</p>
    </div>

    <div class="section-heading"><h2>Frequently asked</h2></div>
    <div class="faq-list">
      <details class="faq-item">
        <summary>How much is the deposit, and when is the rest due?</summary>
        <p>A small deposit secures your date when your booking is confirmed. The remaining balance is settled on delivery day, before setup begins. Your booking summary always shows the exact split.</p>
      </details>
      <details class="faq-item">
        <summary>What's your delivery area, and is there a fee?</summary>
        <p>We're based in Polomolok, South Cotabato and deliver across nearby towns. Delivery fees are distance-based and shown automatically once you enter your address at checkout — no hidden charges.</p>
      </details>
      <details class="faq-item">
        <summary>Is setup and pickup really included?</summary>
        <p>Yes — our crew delivers, sets up your tables and chairs ahead of your event, then returns afterward for pickup. You don't need to lift or arrange anything yourself.</p>
      </details>
      <details class="faq-item">
        <summary>Can I cancel or move my date?</summary>
        <p>Life happens — message us as early as you can through chat or your account, and we'll do our best to rebook you to a new date. Deposit terms for cancellations are outlined at checkout.</p>
      </details>
      <details class="faq-item">
        <summary>What if something gets damaged during the event?</summary>
        <p>Normal wear is expected and never charged. For accidental damage or loss, our team will walk you through it personally — we'd rather talk it through than surprise you with a bill.</p>
      </details>
    </div>

    <div class="contact-panel">
      <div>
        <h2>Planning something soon?</h2>
        <p>Reach out and we'll personally check availability for your date — usually within a day.</p>
      </div>
      <div class="contact-details">
        <div class="contact-row"><span class="k">Area</span><span class="v">Polomolok, South Cotabato</span></div>
        <div class="contact-row"><span class="k">Phone</span><span class="v">${adminCallLink()}</span></div>
        <div class="contact-row"><span class="k">Email</span><span class="v">backyardeventsrental@gmail.com</span></div>
        <div class="contact-row"><span class="k">Hours</span><span class="v">Mon–Sat, 8am–6pm</span></div>
        <div class="contact-row"><span class="k">Facebook</span><span class="v"><a class="facebook-link" href="https://www.facebook.com/BackyardEventsRental/" target="_blank" rel="noopener noreferrer"><span class="facebook-logo" aria-hidden="true">f</span><span>Open Facebook page</span></a></span></div>
      </div>
    </div>`;

  document.getElementById('hero-cta-book').addEventListener('click', () => document.getElementById('nav-book').click());
  document.getElementById('hero-cta-how').addEventListener('click', () => {
    document.getElementById('how-it-works').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  state.itemTypes = await api('/inventory/item-types');
  document.getElementById('avail-date').addEventListener('change', renderItemGrid);
  renderItemGrid();
  renderTestimonials();

  if (state.itemTypes.length) {
    const browseSelect = document.getElementById('browse-avail-item');
    browseSelect.innerHTML = state.itemTypes.map(it => `<option value="${it.id}">${escapeHtml(it.name)}</option>`).join('');
    const browseCal = initMonthCalendar({
      idPrefix: 'browse-cal',
      itemTypeId: browseSelect.value,
      onDayClick: (date) => {
        sessionStorage.setItem('prefill_book_date', date);
        document.getElementById('nav-book').click();
      },
    });
    browseSelect.addEventListener('change', () => browseCal.setItemTypeId(browseSelect.value));
  } else {
    document.getElementById('browse-avail-item').innerHTML = '<option>No items set up yet</option>';
  }
  renderBrowsePackages();
}

// "What's available" on the landing page shows individual items above, but
// a lot of hosts would rather just pick a ready-made bundle for their event
// size — same GET /settings/packages data and card layout as the "Ready-made
// packages" step inside Book (renderBook), just surfaced earlier so browsing
// visitors see it before they've even started an order.
async function renderBrowsePackages() {
  const section = document.getElementById('browse-packages-section');
  const grid = document.getElementById('browse-packages-grid');
  if (!section || !grid) return;
  let packages = [];
  try {
    packages = await api('/settings/packages');
  } catch { /* non-fatal — the section just won't render */ }
  if (!packages.length) return;

  section.classList.remove('hidden');
  grid.innerHTML = packages.map((p) => `
    <div class="card item-card package-card" data-package-id="${p.id}">
      ${renderItemPhoto(p)}
      <h3>${escapeHtml(p.name)}</h3>
      ${p.description ? `<p class="muted" style="margin:4px 0;">${escapeHtml(p.description)}</p>` : ''}
      <p class="muted" style="margin:4px 0;">${p.items.map((i) => `${i.quantity}× ${escapeHtml(i.item_type_name)}`).join(', ')}</p>
      ${p.package_price ? `<div class="rate">Reference price: ₱${formatPeso(p.package_price)}</div>` : ''}
      <button type="button" class="primary browse-package-btn" data-package-id="${p.id}" style="margin-top:8px; width:100%;">Book this package</button>
    </div>`).join('');
  initItemPhotoCarousels(grid);

  // Booking a package from here just sends the customer into the normal
  // Book flow with the package pre-selected — renderBook() re-fetches
  // packages and reads this to auto-fill the cart, so there's one source
  // of truth for "apply a package" rather than duplicating that logic here.
  grid.querySelectorAll('.browse-package-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.pendingPackageId = Number(btn.dataset.packageId);
      document.getElementById('nav-book').click();
    });
  });
}

// Loads real, published customer reviews (GET /loyalty/reviews) for the
// landing page. Shows a friendly "be the first" prompt when there aren't
// any yet, instead of ever falling back to made-up sample reviews.
async function renderTestimonials() {
  const grid = document.getElementById('testimonial-grid');
  if (!grid) return;
  try {
    const reviews = await api('/loyalty/reviews');
    if (!reviews || reviews.length === 0) {
      grid.innerHTML = `
        <div class="testimonial testimonial-empty">
          <p class="quote">No reviews yet — be the first to share how your event went!</p>
        </div>`;
      return;
    }
    grid.innerHTML = reviews.slice(0, 6).map(r => `
      <div class="testimonial">
        <span class="quote-mark">&ldquo;</span>
        <div class="stars">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</div>
        <p class="quote">${escapeHtml(r.comment || '')}</p>
        <div class="who">${escapeHtml(r.customer_name)}</div>
        ${r.admin_response ? `<div class="admin-response"><strong>Our reply:</strong> ${escapeHtml(r.admin_response)}</div>` : ''}
      </div>`).join('');
  } catch (e) {
    grid.innerHTML = `<p class="muted">Couldn't load reviews right now.</p>`;
  }
}

async function renderItemGrid() {
  const grid = document.getElementById('item-grid');
  const date = document.getElementById('avail-date').value;
  grid.innerHTML = state.itemTypes.map(it => `
    <div class="card item-card" data-id="${it.id}">
      ${renderItemPhoto(it)}
      <h3>${escapeHtml(it.name)}</h3>
      <div class="rate">${it.base_rental_rate ? '₱' + it.base_rental_rate + ' / event' : 'Rate TBD'}</div>
      <div class="availability" id="avail-${it.id}">Checking availability…</div>
    </div>`).join('');
  initItemPhotoCarousels(grid);

  for (const it of state.itemTypes) {
    try {
      const a = await api(`/inventory/availability?item_type_id=${it.id}&start_date=${date}&end_date=${date}`);
      const el = document.getElementById(`avail-${it.id}`);
      el.textContent = `${a.available} available on ${date}`;
      if (a.available <= 3) el.classList.add('low');
      if (a.available <= 0) {
        el.textContent = `Sold out on ${date}`;
        const waitlistBtn = document.createElement('button');
        waitlistBtn.type = 'button';
        waitlistBtn.className = 'btn small';
        waitlistBtn.style.marginTop = '6px';
        waitlistBtn.textContent = 'Notify me if this frees up';
        waitlistBtn.addEventListener('click', async () => {
          if (!state.accessToken || state.user?.role !== 'customer') {
            toast('Please log in as a customer to join the waitlist.', 'error');
            document.getElementById('nav-account')?.click();
            return;
          }
          const qty = Number(prompt(`How many ${it.name} do you need on ${date}?`, '1'));
          if (!qty || qty <= 0) return;
          waitlistBtn.disabled = true;
          waitlistBtn.textContent = 'Joining…';
          try {
            await api('/waitlist', { method: 'POST', body: { item_type_id: it.id, event_date: date, quantity: qty } });
            toast("You're on the waitlist — we'll let you know if it frees up.", 'ok');
            waitlistBtn.textContent = 'On the waitlist ✓';
          } catch (err) {
            toast(err.message, 'error');
            waitlistBtn.disabled = false;
            waitlistBtn.textContent = 'Notify me if this frees up';
          }
        });
        el.after(waitlistBtn);
      }
    } catch {
      document.getElementById(`avail-${it.id}`).textContent = 'Unavailable to check right now';
    }
  }
}

async function renderBook() {
  if (!state.user || state.user.role !== 'customer' || !getCustomerId()) {
    if (state.user?.role === 'customer') {
      showCustomerAccountPrompt();
      return;
    }
    app.innerHTML = state.portalSession
      ? `<div class="card"><p>Booking is for customer accounts. You're signed in to ${state.portalSession.label} — head to your dashboard to manage bookings there.</p></div>`
      : `<div class="card"><p>Please log in or create an account to book items.</p></div>`;
    renderAccountForm();
    return;
  }

  // Customers can land here directly after login (before ever visiting the
  // marketing "browse" page), so make sure the catalog is loaded here too.
  if (!state.itemTypes.length) state.itemTypes = await api('/inventory/item-types');

  app.innerHTML = `
    <div class="section-heading"><h2>Order</h2></div>

    <div class="kiosk-steps" id="kiosk-steps">
      <div class="kiosk-step ${'active'}" data-step="1"><span class="ks-icon">🪑</span>1. Choose items</div>
      <div class="kiosk-step" data-step="2"><span class="ks-icon">🗓️</span>2. Delivery &amp; date</div>
      <div class="kiosk-step" data-step="3"><span class="ks-icon">✅</span>3. Review &amp; confirm</div>
    </div>

    <!-- Step 1: kiosk-style catalog — photo + quantity stepper per item,
         like ordering at a McDonald's kiosk: browse everything on offer,
         tap +/- to build your order. -->
    <div class="card kiosk-panel" id="kiosk-panel-1" data-panel="1">

      <!-- Planner: the "not sure how many to get?" helper. Guest count is
           required; venue size is optional and, when given, also answers
           "will my guests actually fit?" — using the same rules the admin
           configures, so it always matches what the business can deliver. -->
      <div class="planner-card" id="planner-card">
        <button type="button" class="planner-head" id="planner-toggle" aria-expanded="false" aria-controls="planner-body">
          <span class="planner-icon">🧮</span>
          <div>
            <h3>Not sure how many to get?</h3>
            <p class="muted">Tell us your guest count — and your venue size, if you know it — and we'll suggest quantities and add them to your order for you.</p>
          </div>
          <span class="planner-chevron">▾</span>
        </button>
        <div id="planner-body" class="planner-body hidden">
          <div class="planner-fields">
            <div class="planner-field">
              <label>Expected guests</label>
              <input type="number" id="guest-count-input" min="1" placeholder="e.g. 80" />
            </div>
            <div class="planner-field">
              <label>Venue size, sqm <span class="optional-tag">optional</span></label>
              <input type="number" id="venue-sqm-input" min="1" placeholder="e.g. 100" />
            </div>
            <button type="button" class="primary" id="suggest-quantities-btn">Suggest quantities</button>
          </div>
          <p class="planner-hint muted">Rough guide: a small backyard is around 30–50 sqm, a covered basketball court is around 300–420 sqm.</p>
          <div id="planner-result" class="planner-result hidden"></div>
        </div>
      </div>

      <div id="package-deals-section" class="hidden" style="margin-top:18px;">
        <h3 style="margin-bottom:2px;">📦 Ready-made packages</h3>
        <p class="muted" style="margin-top:0; margin-bottom:12px;">Tap a package to instantly fill your order with its items — you can still fine-tune quantities afterward.</p>
        <div id="package-deals-grid" class="kiosk-item-grid"></div>
      </div>

      <p class="muted" style="margin-top:18px;">Or browse and tap + to add items yourself. You can adjust quantities any time before checking out.</p>
      <div id="kiosk-item-grid" class="kiosk-item-grid">Loading catalog…</div>
      <div id="cart-note" class="muted" style="margin-top:10px;"></div>
      <div id="cart-total" class="cart-total hidden"></div>
      <div class="assisted-order-panel">
        <strong>Need help using the website?</strong>
        <span class="muted">Admin can help choose items, prepare the order, or answer questions.</span>
        <div class="assisted-order-actions">
          <button type="button" class="secondary-btn" id="assisted-order-btn">💬 Ask admin to help me order</button>
          ${adminCallLink(`Call ${ADMIN_PHONE_DISPLAY}`)}
        </div>
      </div>
      <button type="button" class="primary" id="step1-next">Next: Delivery &amp; date →</button>
    </div>

    <!-- Step 2: when, and where it goes -->
    <div class="card kiosk-panel hidden" id="kiosk-panel-2" data-panel="2">
      <label>Event date</label>
      <input type="date" id="book-date" min="${new Date().toISOString().slice(0, 10)}" required />
      <div id="blackout-note" style="margin-top:6px;"></div>
      <div id="weather-note" style="margin-top:6px;"></div>

      <label>How would you like to get your order?</label>
      <div class="fulfillment-toggle">
        <label><input type="radio" name="fulfillment" value="pickup" checked /> Pickup (free)</label>
        <label><input type="radio" name="fulfillment" value="delivery" /> Delivery</label>
      </div>

      <div id="delivery-fields" style="display:none;">
        <div id="saved-address-box" class="hidden" style="margin-bottom:10px;">
          <button type="button" class="nav-btn" id="use-saved-address">📌 Use my saved address</button>
        </div>
        <label>Delivery address</label>
        <input type="text" id="book-address" placeholder="Full delivery address (Poblacion, Polomolok area)" />
        <label class="terms-check" id="save-address-row" style="margin-top:4px;">
          <input type="checkbox" id="save-as-default-address" /> Save this as my default delivery address
        </label>
        <div id="delivery-fee-note" class="muted"></div>
      </div>

      <div id="addon-picker"></div>

      <div class="kiosk-nav">
        <button type="button" class="nav-btn" id="step2-back">← Back</button>
        <button type="button" class="primary" id="step2-next">Next: Review &amp; confirm →</button>
      </div>
    </div>

    <!-- Step 3: review, agree to terms, submit for admin approval -->
    <div class="card kiosk-panel hidden" id="kiosk-panel-3" data-panel="3">
      <div id="order-review"></div>

      <label>Confirm the number we should call for this order</label>
      <input type="tel" id="book-contact-number" placeholder="e.g. 0917 123 4567" />

      <details class="terms-box">
        <summary>Terms &amp; Conditions</summary>
        <pre id="terms-text" class="muted">Loading terms…</pre>
      </details>
      <label class="terms-check">
        <input type="checkbox" id="terms-accepted" />
        I have read and agree to the Terms &amp; Conditions above.
      </label>
      <div id="price-summary" class="muted" style="margin-top:12px;"></div>
      <button type="button" class="nav-btn" id="preview-quotation">View quotation breakdown</button>
      <button class="primary" id="submit-booking">Submit Booking Request</button>
      <p class="muted">Your booking is reviewed personally by the admin and isn't confirmed until approved — even after payment. Once approved (or if there's a question about your order), the admin will reach out to you directly. For delivery orders, the 50% deposit is only requested once your booking is accepted.</p>
      <div class="kiosk-nav">
        <button type="button" class="nav-btn" id="step3-back">← Back</button>
      </div>
    </div>`;

  // --- Step navigation --------------------------------------------------
  function goToStep(n) {
    [1, 2, 3].forEach((i) => {
      document.getElementById(`kiosk-panel-${i}`).classList.toggle('hidden', i !== n);
      document.querySelector(`.kiosk-step[data-step="${i}"]`).classList.toggle('active', i === n);
      document.querySelector(`.kiosk-step[data-step="${i}"]`).classList.toggle('done', i < n);
    });
    if (n === 3) renderOrderReview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  document.getElementById('step1-next').addEventListener('click', () => {
    if (getCartItems().length === 0) { toast('Add at least one item to your order first.', 'error'); return; }
    goToStep(2);
  });
  document.getElementById('assisted-order-btn').addEventListener('click', openAssistedOrderChat);
  document.getElementById('step2-back').addEventListener('click', () => goToStep(1));
  document.getElementById('step2-next').addEventListener('click', () => {
    const event_date = document.getElementById('book-date').value;
    if (!event_date) { toast('Please choose an event date.', 'error'); return; }
    const blackoutConflict = findBlackoutConflict(event_date);
    if (blackoutConflict) {
      toast(`We're closed on ${event_date} (${blackoutConflict.reason}) — please choose another date.`, 'error');
      return;
    }
    const isDelivery = document.querySelector('input[name="fulfillment"]:checked').value === 'delivery';
    const addressVal = document.getElementById('book-address').value.trim();
    if (isDelivery && !addressVal) {
      toast('Please enter a delivery address, or switch to pickup.', 'error');
      return;
    }
    goToStep(3);
  });
  document.getElementById('step3-back').addEventListener('click', () => goToStep(2));

  // --- Step 3: plain-language order review, shown before submit ---------
  function renderOrderReview() {
    const items = getCartItems();
    const event_date = document.getElementById('book-date').value;
    const fulfillment_method = document.querySelector('input[name="fulfillment"]:checked')?.value || 'pickup';
    const addressVal = addressInput.value.trim();
    const addonRows = [...document.querySelectorAll('.addon-qty')]
      .map((input) => ({ qty: Number(input.value) || 0, addon: (addonTypes || []).find((a) => a.id === Number(input.dataset.addonId)), label: input.closest('.booking-line')?.querySelector('span')?.textContent || 'add-on' }))
      .filter((r) => r.qty > 0);

    let itemsTotal = 0;
    let hasUnknownRate = false;
    items.forEach((i) => {
      const it = state.itemTypes.find((t) => t.id === i.item_type_id);
      if (it && it.base_rental_rate != null) itemsTotal += Number(it.base_rental_rate) * i.quantity;
      else hasUnknownRate = true;
    });
    const addonsTotal = addonRows.reduce((sum, r) => sum + (r.addon?.rate != null ? Number(r.addon.rate) * r.qty : 0), 0);
    const grandTotal = itemsTotal + addonsTotal;

    document.getElementById('order-review').innerHTML = `
      <h3>Review your order</h3>
      <ul class="review-list">
        ${items.map((i) => `<li>${i.quantity}× ${escapeHtml(state.itemTypes.find((t) => t.id === i.item_type_id)?.name || '')}</li>`).join('')}
        ${addonRows.length ? addonRows.map((r) => `<li>${escapeHtml(`${r.qty}× ${r.label}`)}</li>`).join('') : ''}
      </ul>
      <div class="review-row"><span>Event date</span><strong>${event_date ? escapeHtml(event_date) : '—'}</strong></div>
      <div class="review-row"><span>Fulfillment</span><strong>${fulfillment_method === 'delivery' ? 'Delivery' : 'Pickup'}</strong></div>
      ${fulfillment_method === 'delivery' ? `<div class="review-row"><span>Deliver to</span><strong>${addressVal ? escapeHtml(addressVal) : '—'}</strong></div>` : ''}
    `;

    document.getElementById('price-summary').innerHTML = `
      Estimated total: <strong>₱${formatPeso(grandTotal)}</strong>
      ${hasUnknownRate ? ' <span>(some items are priced upon confirmation and aren\'t included yet)</span>' : ''}
      <br><span>Delivery fee (if applicable) and any seasonal adjustments are confirmed with your booking — see the full quotation breakdown above for the exact figure.</span>
    `;
  }

  // Section 8: show the live T&Cs (rendered from current business_settings)
  // before the customer can submit. The checkbox is a UX gate — the real
  // enforcement is server-side in POST /bookings, since a client can't be trusted.
  fetch('/settings/terms').then(r => r.json()).then(({ text }) => {
    document.getElementById('terms-text').textContent = text;
  }).catch(() => {
    document.getElementById('terms-text').textContent = 'Could not load terms — please try again.';
  });

  // If the customer tapped a date on the Dashboard's availability calendar,
  // arrive here with that date already filled in instead of making them
  // re-type it.
  const prefillDate = sessionStorage.getItem('prefill_book_date');
  if (prefillDate) {
    document.getElementById('book-date').value = prefillDate;
    sessionStorage.removeItem('prefill_book_date');
  }

  let deliveryFee = 0;
  const deliveryFields = document.getElementById('delivery-fields');
  const deliveryFeeNote = document.getElementById('delivery-fee-note');
  const addressInput = document.getElementById('book-address');

  // --- Saved default address (regular customers) --------------------
  // If this customer already has an address on file (Profile & Settings,
  // or a previous "save as default" checkbox), offer a one-tap fill
  // instead of making them re-type it every time. No map/pin — just the
  // saved address text, dropped straight into the same editable field.
  let savedCustomer = null;
  try {
    const customerId = getCustomerId();
    if (customerId) savedCustomer = await api(`/customers/${customerId}`);
  } catch { /* non-fatal — saved-address shortcut just won't show */ }
  // Pre-fill with the number already on file, but this stays a normal
  // editable input every time — the customer may want to give a different
  // number for this particular order (e.g. calling from someone else's
  // phone that day), and we snapshot whatever's here onto the booking
  // itself rather than assuming the profile number is still right.
  const contactNumberInput = document.getElementById('book-contact-number');
  if (savedCustomer && savedCustomer.contact_number) {
    contactNumberInput.value = savedCustomer.contact_number;
  }

  const savedAddressBox = document.getElementById('saved-address-box');
  if (savedCustomer && savedCustomer.address) {
    savedAddressBox.classList.remove('hidden');
    document.getElementById('use-saved-address').addEventListener('click', async () => {
      addressInput.value = savedCustomer.address;
      refreshDeliveryQuote();
    });
  }

  document.querySelectorAll('input[name="fulfillment"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const isDelivery = document.querySelector('input[name="fulfillment"]:checked').value === 'delivery';
      deliveryFields.style.display = isDelivery ? '' : 'none';
      if (!isDelivery) { deliveryFee = 0; deliveryFeeNote.textContent = ''; }
    });
  });

  // Delivery fee is calculated from the typed address, geocoded once on
  // the server (no live map, no device GPS/location access — the delivery
  // crew works from the plain address text, same as everyone else).
  async function refreshDeliveryQuote() {
    const address = addressInput.value.trim();
    if (!address) { deliveryFeeNote.textContent = ''; deliveryFee = 0; return; }
    deliveryFeeNote.textContent = 'Checking delivery fee…';
    try {
      const quote = await api(`/settings/delivery-quote?address=${encodeURIComponent(address)}`);
      if (quote.within_radius === false) {
        deliveryFee = 0;
        deliveryFeeNote.textContent = quote.note || 'That address is outside our usual delivery radius — our team will confirm delivery in person.';
      } else {
        deliveryFee = quote.delivery_fee;
        deliveryFeeNote.textContent = `Delivery fee for this address: ₱${quote.delivery_fee} (${quote.zone})`;
      }
    } catch (err) {
      deliveryFee = 0;
      deliveryFeeNote.textContent = err.message || 'Could not calculate a delivery fee for that address — our team will confirm it manually.';
    }
  }
  addressInput.addEventListener('blur', refreshDeliveryQuote);

  const dateInput = document.getElementById('book-date');

  // --- Blackout dates (business-wide closures) — new feature -------------
  // Fetched once per visit to the Book page (public endpoint, no auth
  // needed) and used purely as a friendlier heads-up on the date field and
  // a client-side guard before Step 3/submit — the real enforcement is
  // server-side in POST /bookings (see routes/bookings.js +
  // services/pricing.js getBlackoutConflict()), so this can never be
  // bypassed just by skipping the check here.
  let blackoutDates = [];
  try {
    blackoutDates = await api('/settings/blackout-dates');
  } catch { /* non-fatal — customer just won't get the early warning */ }

  function findBlackoutConflict(dateStr) {
    if (!dateStr) return null;
    const d = new Date(dateStr);
    return blackoutDates.find((b) => {
      if (!b.is_active) return false;
      return d >= new Date(b.start_date) && d <= new Date(b.end_date);
    }) || null;
  }

  const blackoutNote = document.getElementById('blackout-note');
  function updateBlackoutNote() {
    const conflict = findBlackoutConflict(dateInput.value);
    if (blackoutNote) {
      blackoutNote.innerHTML = conflict
        ? `<div class="weather-flag weather-flag-warning">🚫 We're closed on this date (${escapeHtml(conflict.reason)}) — please choose another date.</div>`
        : '';
    }
    return conflict;
  }
  dateInput?.addEventListener('change', updateBlackoutNote);

  // --- Weather advisory for the chosen event date (new feature) -----------
  // Tables/chairs/tents live outdoors at the event, so a rain/wind/heat
  // heads-up is genuinely useful while the customer is still picking a date.
  const weatherNote = document.getElementById('weather-note');
  if (dateInput && weatherNote) {
    dateInput.addEventListener('change', async () => {
      const date = dateInput.value;
      if (!date) { weatherNote.innerHTML = ''; return; }
      weatherNote.innerHTML = '<span class="muted">Checking weather for that date…</span>';
      try {
        const forecast = await api(`/weather/forecast?date=${encodeURIComponent(date)}`);
        if (!forecast.available) {
          weatherNote.innerHTML = `<span class="muted">${forecast.reason || ''}</span>`;
          return;
        }
        const f = forecast.forecast;
        const flags = forecast.advisory.map(a =>
          `<div class="weather-flag weather-flag-${a.level}">${a.message}</div>`).join('');
        weatherNote.innerHTML = `
          <div class="weather-card">
            <strong>${f.condition}</strong> — ${f.temp_min_c}°–${f.temp_max_c}°C, rain chance ${f.rain_chance_percent}%, wind up to ${f.wind_gust_kmh} km/h
            ${flags}
          </div>`;
      } catch (err) {
        weatherNote.innerHTML = '';
      }
    });
  }

  // --- Printable quotation for the current draft (new feature) -----------
  // Lets a customer see/download a full breakdown (a "quotation") before
  // they even submit the booking request.
  const previewBtn = document.getElementById('preview-quotation');
  if (previewBtn) {
    previewBtn.addEventListener('click', async () => {
      const event_date = document.getElementById('book-date').value;
      const fulfillment_method = document.querySelector('input[name="fulfillment"]:checked').value;
      const items = getCartItems();
      const addons = [...addonPicker.querySelectorAll('.addon-qty')]
        .map(input => ({ addon_id: Number(input.dataset.addonId), quantity: Number(input.value) }))
        .filter(a => a.quantity > 0);
      if (items.length === 0) { toast('Add at least one item first.', 'error'); return; }
      const idleLabel = previewBtn.textContent;
      previewBtn.disabled = true;
      previewBtn.textContent = 'Preparing quotation…';
      try {
        await openQuotationDocument({
          items, addons, fulfillment_method,
          customerName: state.user?.name || '',
          eventDate: event_date || null,
          isReceipt: false,
        });
      } catch (err) {
        toast(err.message || 'Could not open the quotation — please try again.', 'error');
      } finally {
        previewBtn.disabled = false;
        previewBtn.textContent = idleLabel;
      }
    });
  }

  // Add-ons: tablecloths, skirting, elastic table covers, etc. — optional,
  // layered on top of whichever tables/chairs are selected above.
  let addonTypes = [];
  try {
    addonTypes = await api('/settings/addons');
  } catch { /* non-fatal — addon picker just won't render */ }
  const addonPicker = document.getElementById('addon-picker');
  if (addonTypes.length > 0) {
    addonPicker.innerHTML = `
      <label style="margin-top:12px;">Add-ons (optional)</label>
      ${addonTypes.map(a => `
        <div class="booking-line">
          <span>${escapeHtml(a.name)}${a.rate != null ? ` — ₱${a.rate} each` : ''}</span>
          <input type="number" class="addon-qty" data-addon-id="${a.id}" min="0" value="0" placeholder="Qty" />
        </div>`).join('')}
      <div id="addon-total" class="cart-total hidden"></div>`;

    // Live running total for add-ons, same idea as the item total in Step 1.
    const addonTotalEl = document.getElementById('addon-total');
    function updateAddonTotal() {
      const rows = [...addonPicker.querySelectorAll('.addon-qty')]
        .map((input) => ({ qty: Number(input.value) || 0, addon: addonTypes.find((a) => a.id === Number(input.dataset.addonId)) }))
        .filter((r) => r.qty > 0);
      if (!rows.length) { addonTotalEl.classList.add('hidden'); addonTotalEl.innerHTML = ''; return; }
      const total = rows.reduce((sum, r) => sum + (r.addon?.rate != null ? Number(r.addon.rate) * r.qty : 0), 0);
      addonTotalEl.classList.remove('hidden');
      addonTotalEl.innerHTML = `Add-ons total: <strong>₱${formatPeso(total)}</strong>`;
    }
    addonPicker.querySelectorAll('.addon-qty').forEach((input) => {
      input.addEventListener('input', () => {
        if (Number(input.value) < 0) input.value = 0;
        updateAddonTotal();
      });
    });
  }

  // --- Step 1: kiosk-style item grid --------------------------------
  // One card per item type (photo + name + rate), each with a +/- qty
  // stepper — like a fast-food kiosk. No dropdown, no "add item" button:
  // everything the shop offers is already on screen.
  const kioskGrid = document.getElementById('kiosk-item-grid');
  const cartNote = document.getElementById('cart-note');
  const cartTotal = document.getElementById('cart-total');

  // Planner ("Not sure how many to get?") starts collapsed — it's a helper
  // for customers who want it, not something everyone needs to see every
  // time. Tapping the header expands it in place; tapping again collapses.
  const plannerToggle = document.getElementById('planner-toggle');
  const plannerBody = document.getElementById('planner-body');
  plannerToggle.addEventListener('click', () => {
    const expanded = plannerToggle.getAttribute('aria-expanded') === 'true';
    plannerToggle.setAttribute('aria-expanded', String(!expanded));
    plannerBody.classList.toggle('hidden', expanded);
    plannerToggle.classList.toggle('is-open', !expanded);
  });

  function renderKioskGrid() {
    kioskGrid.innerHTML = state.itemTypes.map((it) => `
      <div class="kiosk-card" data-id="${it.id}">
        ${renderItemPhoto(it)}
        <h4>${escapeHtml(it.name)}</h4>
        <div class="rate">${it.base_rental_rate ? '₱' + it.base_rental_rate + ' / event' : 'Rate TBD'}</div>
        <div class="qty-stepper">
          <button type="button" class="qty-minus" data-id="${it.id}" aria-label="Decrease quantity">−</button>
          <input type="number" class="line-qty" data-id="${it.id}" min="0" value="0" inputmode="numeric" />
          <button type="button" class="qty-plus" data-id="${it.id}" aria-label="Increase quantity">+</button>
        </div>
      </div>`).join('');
    initItemPhotoCarousels(kioskGrid);

    kioskGrid.querySelectorAll('.qty-plus').forEach((btn) => btn.addEventListener('click', () => {
      const input = kioskGrid.querySelector(`.line-qty[data-id="${btn.dataset.id}"]`);
      input.value = Math.max(0, Number(input.value || 0) + 1);
      updateCartNote();
    }));
    kioskGrid.querySelectorAll('.qty-minus').forEach((btn) => btn.addEventListener('click', () => {
      const input = kioskGrid.querySelector(`.line-qty[data-id="${btn.dataset.id}"]`);
      input.value = Math.max(0, Number(input.value || 0) - 1);
      updateCartNote();
    }));
    kioskGrid.querySelectorAll('.line-qty').forEach((input) => input.addEventListener('input', () => {
      if (Number(input.value) < 0) input.value = 0;
      updateCartNote();
    }));
    updateCartNote();
  }
  renderKioskGrid();

  if (state.layoutOrderDraft?.items?.length) {
    fillLinesWith(state.layoutOrderDraft.items);
    const layoutName = state.layoutOrderDraft.name || 'your layout';
    const planningCount = state.layoutOrderDraft.planningOnly?.length || 0;
    const note = planningCount
      ? ` ${planningCount} planning-only item${planningCount === 1 ? '' : 's'} were left out because they are not currently rentable.`
      : '';
    cartNote.textContent = `Items from ${layoutName} are ready in your order.${note}`;
    state.layoutOrderDraft = null;
    localStorage.removeItem('ld_order_draft_v1');
  }

  function getCartItems() {
    if (!kioskGrid) return [];
    return [...kioskGrid.querySelectorAll('.line-qty')]
      .map((input) => ({ item_type_id: Number(input.dataset.id), quantity: Number(input.value) || 0 }))
      .filter((i) => i.quantity > 0);
  }

  function updateCartNote() {
    const items = getCartItems();
    cartNote.textContent = items.length
      ? `In your order: ${items.map((i) => `${i.quantity}× ${state.itemTypes.find((t) => t.id === i.item_type_id)?.name || ''}`).join(', ')}`
      : 'Your order is empty — tap + on anything you need.';
    renderCartTotal(items);
  }

  // Live running total for Step 1 — updates the instant a quantity changes,
  // so a customer can see roughly what they're spending before moving on.
  // This is an estimate from each item's base rate; add-ons, delivery fee,
  // and any seasonal adjustments are added later and shown in full in the
  // quotation breakdown / review step.
  function renderCartTotal(items) {
    if (!items.length) { cartTotal.classList.add('hidden'); cartTotal.innerHTML = ''; return; }
    let total = 0;
    let hasUnknownRate = false;
    items.forEach((i) => {
      const it = state.itemTypes.find((t) => t.id === i.item_type_id);
      if (it && it.base_rental_rate != null) total += Number(it.base_rental_rate) * i.quantity;
      else hasUnknownRate = true;
    });
    cartTotal.classList.remove('hidden');
    cartTotal.innerHTML = `Estimated total: <strong>₱${formatPeso(total)}</strong>` +
      (hasUnknownRate ? ' <span class="muted">(some items are priced upon confirmation and aren\'t included yet)</span>' : '') +
      ' <span class="muted">— add-ons, delivery fee, and any seasonal adjustments are added later.</span>';
  }

  // Sets the cart to a given set of { item_type_id, quantity } lines,
  // replacing whatever's currently there — used by both the guest-count
  // suggester and the package quick-select below.
  function fillLinesWith(itemLines) {
    kioskGrid.querySelectorAll('.line-qty').forEach((input) => { input.value = 0; });
    itemLines.forEach(({ item_type_id, quantity }) => {
      const input = kioskGrid.querySelector(`.line-qty[data-id="${item_type_id}"]`);
      if (input) input.value = quantity;
    });
    updateCartNote();
  }

  // --- Guest-count → suggested quantities (the "planner") ---------------
  // Renders its answer right into the card instead of a string of alert()
  // popups, so a customer can read it calmly and still see their cart
  // update live underneath.
  document.getElementById('suggest-quantities-btn').addEventListener('click', async () => {
    const guestCount = Number(document.getElementById('guest-count-input').value);
    const venueSqm = Number(document.getElementById('venue-sqm-input').value) || null;
    const resultBox = document.getElementById('planner-result');
    if (!guestCount || guestCount <= 0) {
      resultBox.classList.remove('hidden');
      resultBox.innerHTML = `<p class="planner-warn">Please enter how many guests you expect first.</p>`;
      return;
    }
    const eventDateForCheck = document.getElementById('book-date')?.value || '';
    resultBox.classList.remove('hidden');
    resultBox.innerHTML = `<p class="muted">Calculating…</p>`;
    try {
      const qs = new URLSearchParams({ guest_count: guestCount });
      if (eventDateForCheck) qs.set('event_date', eventDateForCheck);
      if (venueSqm) qs.set('venue_sqm', venueSqm);
      const { suggestions, space_estimate, max_guests_by_venue_sqm } = await api(`/settings/guest-count-suggestion?${qs.toString()}`);
      if (!suggestions.length) {
        resultBox.innerHTML = `<p class="planner-warn">We haven't set up suggestion rules yet — please add items manually below, or chat with us and we'll help you figure out quantities.</p>`;
        return;
      }
      fillLinesWith(suggestions.map(s => ({ item_type_id: s.item_type_id, quantity: s.suggested_quantity })));

      const lines = suggestions.map(s => `<li><strong>${s.suggested_quantity}×</strong> ${escapeHtml(s.item_type_name)}</li>`).join('');
      const shortfalls = suggestions.filter((s) => s.enough_stock === false);

      let venueLine = '';
      if (venueSqm && max_guests_by_venue_sqm && max_guests_by_venue_sqm.max_guests != null) {
        const fits = max_guests_by_venue_sqm.max_guests >= guestCount;
        venueLine = fits
          ? `<p class="planner-ok">✅ Good fit — a ${venueSqm} sqm venue comfortably seats up to ~${max_guests_by_venue_sqm.max_guests} guests at this setup.</p>`
          : `<p class="planner-warn">⚠️ A ${venueSqm} sqm venue comfortably fits around ~${max_guests_by_venue_sqm.max_guests} guests at this setup — a bit tight for ${guestCount}. You could trim quantities below, or chat with us for layout ideas.</p>`;
      }

      resultBox.innerHTML = `
        <p class="planner-added">✅ Added to your order for ${guestCount} guests:</p>
        <ul class="planner-list">${lines}</ul>
        ${space_estimate ? `<p class="muted">Estimated setup space needed: ~${space_estimate.total_sqm} sqm.</p>` : ''}
        ${venueLine}
        ${shortfalls.length ? `<p class="planner-warn">⚠️ Heads up: we may not have enough ${shortfalls.map(s => escapeHtml(s.item_type_name)).join(', ')} in stock for that date at this quantity — you can adjust below, or try a nearby date.</p>` : ''}
        <p class="muted">Feel free to fine-tune any quantity below before moving on.</p>`;
    } catch (err) {
      resultBox.innerHTML = `<p class="planner-warn">${escapeHtml(err.message || 'Could not calculate a suggestion right now.')}</p>`;
    }
  });

  // --- Package deals — visible cards, not a buried dropdown --------------
  // A package auto-fills the cart with a preset item list — the final price
  // shown afterward still comes from each item's normal rate (the
  // package_price is a reference figure only, shown as a note).
  let packages = [];
  try {
    packages = await api('/settings/packages');
  } catch { /* non-fatal — the section just won't render */ }
  const packageSection = document.getElementById('package-deals-section');
  const packageGrid = document.getElementById('package-deals-grid');
  if (packages.length > 0) {
    packageSection.classList.remove('hidden');
    packageGrid.innerHTML = packages.map((p) => `
      <div class="kiosk-card package-card" data-package-id="${p.id}">
        ${renderItemPhoto(p)}
        <h4>${escapeHtml(p.name)}</h4>
        ${p.description ? `<p class="muted" style="margin:4px 0;">${escapeHtml(p.description)}</p>` : ''}
        <p class="muted" style="margin:4px 0;">${p.items.map((i) => `${i.quantity}× ${escapeHtml(i.item_type_name)}`).join(', ')}</p>
        ${p.package_price ? `<div class="rate">Reference price: ₱${formatPeso(p.package_price)}</div>` : ''}
        <button type="button" class="primary apply-package-btn" data-package-id="${p.id}" style="margin-top:8px; width:100%;">Add this package to my order</button>
      </div>`).join('');
    initItemPhotoCarousels(packageGrid);
    packageGrid.querySelectorAll('.apply-package-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pkg = packages.find((p) => p.id === Number(btn.dataset.packageId));
        if (!pkg) return;
        fillLinesWith(pkg.items.map((i) => ({ item_type_id: i.item_type_id, quantity: i.quantity })));
        btn.textContent = 'Added ✓ — adjust quantities below if needed';
        window.scrollTo({ top: kioskGrid.getBoundingClientRect().top + window.scrollY - 20, behavior: 'smooth' });
      });
    });

    // Landed here via "Book this package" on the browse page's "What's
    // available" section (see renderBrowsePackages) — auto-apply it so the
    // customer doesn't have to find and tap the same card again.
    if (state.pendingPackageId) {
      const preselected = packages.find((p) => p.id === state.pendingPackageId);
      if (preselected) {
        fillLinesWith(preselected.items.map((i) => ({ item_type_id: i.item_type_id, quantity: i.quantity })));
        const btn = packageGrid.querySelector(`.apply-package-btn[data-package-id="${preselected.id}"]`);
        if (btn) btn.textContent = 'Added ✓ — adjust quantities below if needed';
      }
      state.pendingPackageId = null;
    }
  }

  // --- "Book again" — pick up the draft stashed by renderMyBookings' ------
  // Book-again button (item lines, add-ons, fulfillment method, delivery
  // address). Deliberately does NOT carry over the event date — the whole
  // point is the customer picks a fresh one — and consumes the draft
  // immediately so it doesn't silently reapply on a later, unrelated visit
  // to the Book page.
  if (state.rebookDraft) {
    const draft = state.rebookDraft;
    state.rebookDraft = null;

    if (draft.items?.length) fillLinesWith(draft.items);

    if (draft.addons?.length) {
      draft.addons.forEach(({ addon_id, quantity }) => {
        const input = addonPicker.querySelector(`.addon-qty[data-addon-id="${addon_id}"]`);
        if (input) input.value = quantity;
      });
      addonPicker.querySelector('.addon-qty')?.dispatchEvent(new Event('input'));
    }

    if (draft.fulfillment_method === 'delivery') {
      const deliveryRadio = document.querySelector('input[name="fulfillment"][value="delivery"]');
      if (deliveryRadio) {
        deliveryRadio.checked = true;
        deliveryRadio.dispatchEvent(new Event('change'));
      }
      if (draft.delivery_address) {
        addressInput.value = draft.delivery_address;
        refreshDeliveryQuote();
      }
    }

    toast('Your past order has been added to the cart — pick a new date to continue.', 'ok');
  }

  async function saveCurrentDraft() {
    const items = getCartItems();
    const addons = [...addonPicker.querySelectorAll('.addon-qty')]
      .map(input => ({ addon_id: Number(input.dataset.addonId), quantity: Number(input.value) }))
      .filter(a => a.quantity > 0);
    const draft = {
      event_date: document.getElementById('book-date').value || null,
      fulfillment_method: document.querySelector('input[name="fulfillment"]:checked')?.value || 'pickup',
      delivery_address: document.getElementById('book-address').value.trim(),
      contact_number: document.getElementById('book-contact-number').value.trim(),
      items,
      addons,
      saved_at: new Date().toISOString(),
    };
    try {
      const name = window.prompt('Name this draft', `Draft ${new Date().toLocaleDateString('en-PH')}`) || `Draft ${new Date().toLocaleDateString('en-PH')}`;
      const saved = await api('/bookings/drafts', { method: 'POST', body: { name, draft } });
      state.savedDrafts = [saved, ...state.savedDrafts];
      renderSavedDrafts();
      toast('Draft saved.', 'ok');
    } catch (err) {
      toast(err.message || 'Could not save this draft.', 'error');
    }
  }

  function applyDraftToForm(draft) {
    if (!draft) return;
    if (draft.event_date) document.getElementById('book-date').value = draft.event_date;
    const radio = document.querySelector(`input[name="fulfillment"][value="${draft.fulfillment_method || 'pickup'}"]`);
    if (radio) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change'));
    }
    if (draft.delivery_address) document.getElementById('book-address').value = draft.delivery_address;
    if (draft.contact_number) document.getElementById('book-contact-number').value = draft.contact_number;
    if (Array.isArray(draft.items)) fillLinesWith(draft.items);
    if (Array.isArray(draft.addons) && addonPicker) {
      addonPicker.querySelectorAll('.addon-qty').forEach((input) => { input.value = 0; });
      draft.addons.forEach(({ addon_id, quantity }) => {
        const input = addonPicker.querySelector(`.addon-qty[data-addon-id="${addon_id}"]`);
        if (input) input.value = quantity;
      });
      addonPicker.querySelectorAll('.addon-qty').forEach((input) => input.dispatchEvent(new Event('input')));
    }
    if (draft.delivery_address) refreshDeliveryQuote();
  }

  function renderSavedDrafts() {
    const wrap = document.getElementById('saved-drafts-panel');
    if (!wrap) return;
    if (!state.savedDrafts.length) {
      wrap.innerHTML = '<div class="muted">No saved drafts yet.</div>';
      return;
    }
    wrap.innerHTML = state.savedDrafts.map((draft) => `
      <div class="booking-line" style="justify-content:space-between; gap:8px;">
        <span>${escapeHtml(draft.name)}<br><small class="muted">${draft.draft_data?.event_date || 'No date yet'}</small></span>
        <div style="display:flex; gap:6px;">
          <button type="button" class="btn small load-draft-btn" data-draft-id="${draft.id}">Load</button>
          <button type="button" class="btn small danger delete-draft-btn" data-draft-id="${draft.id}">Delete</button>
        </div>
      </div>`).join('');

    wrap.querySelectorAll('.load-draft-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const draft = state.savedDrafts.find((d) => d.id === Number(btn.dataset.draftId));
        if (!draft) return;
        applyDraftToForm(draft.draft_data || {});
        toast('Draft loaded into your booking.', 'ok');
      });
    });

    wrap.querySelectorAll('.delete-draft-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          await api(`/bookings/drafts/${btn.dataset.draftId}`, { method: 'DELETE' });
          state.savedDrafts = state.savedDrafts.filter((d) => d.id !== Number(btn.dataset.draftId));
          renderSavedDrafts();
          toast('Draft deleted.', 'ok');
        } catch (err) {
          toast(err.message || 'Could not delete draft.', 'error');
        }
      });
    });
  }

  async function refreshSavedDrafts() {
    try {
      state.savedDrafts = await api('/bookings/drafts');
    } catch {
      state.savedDrafts = [];
    }
    renderSavedDrafts();
  }

  const draftPanel = document.getElementById('saved-drafts-panel');
  if (draftPanel) {
    draftPanel.innerHTML = '<div class="muted">Loading drafts…</div>';
  }
  await refreshSavedDrafts();

  const saveDraftBtn = document.createElement('button');
  saveDraftBtn.type = 'button';
  saveDraftBtn.className = 'secondary-btn';
  saveDraftBtn.textContent = 'Save quote draft';
  saveDraftBtn.addEventListener('click', saveCurrentDraft);
  const step1Panel = document.getElementById('kiosk-panel-1');
  if (step1Panel) {
    const draftWrap = document.createElement('div');
    draftWrap.innerHTML = `
      <div class="section-heading" style="margin-top:18px;"><h3>Saved quote drafts</h3></div>
      <div id="saved-drafts-panel" class="card"></div>
      <div style="margin-top:10px;"><button type="button" class="secondary-btn" id="save-quote-draft-btn">Save current draft</button></div>
    `;
    step1Panel.appendChild(draftWrap);
    document.getElementById('save-quote-draft-btn').addEventListener('click', saveCurrentDraft);
    renderSavedDrafts();
  }

  document.getElementById('submit-booking').addEventListener('click', async () => {
    const submitBtn = document.getElementById('submit-booking');
    // Guard against double-clicks / double-taps on a slow connection —
    // without this, a customer who isn't sure the tap registered could
    // submit the same order twice.
    if (submitBtn.disabled) return;

    const event_date = document.getElementById('book-date').value;
    const fulfillment_method = document.querySelector('input[name="fulfillment"]:checked').value;
    const delivery_address = fulfillment_method === 'delivery' ? addressInput.value.trim() : undefined;
    const contact_number = document.getElementById('book-contact-number').value.trim();
    const items = getCartItems();
    const addons = [...addonPicker.querySelectorAll('.addon-qty')]
      .map(input => ({ addon_id: Number(input.dataset.addonId), quantity: Number(input.value) }))
      .filter(a => a.quantity > 0);

    if (!event_date || items.length === 0) {
      toast('Please fill in the event date and add at least one item.', 'error');
      return;
    }
    const blackoutConflict = findBlackoutConflict(event_date);
    if (blackoutConflict) {
      toast(`We're closed on ${event_date} (${blackoutConflict.reason}) — please choose another date.`, 'error');
      return;
    }
    if (fulfillment_method === 'delivery' && !delivery_address) {
      toast('Please enter a delivery address, or switch to pickup.', 'error');
      return;
    }
    // Real enforcement is server-side (POST /bookings) — this is just a
    // quick client-side check so a customer isn't sent all the way through
    // the request only to get bounced by the server for an empty field.
    if (!contact_number) {
      toast('Please confirm a phone number for this order.', 'error');
      return;
    }
    if (!document.getElementById('terms-accepted').checked) {
      toast('Please agree to the Terms & Conditions before submitting.', 'error');
      return;
    }

    const idleLabel = submitBtn.textContent;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting…';
    try {
      // If the customer opted in, save this address as their default so
      // regular customers can just tap "Use my saved address" next time
      // instead of retyping it.
      const saveDefaultCheckbox = document.getElementById('save-as-default-address');
      if (fulfillment_method === 'delivery' && saveDefaultCheckbox && saveDefaultCheckbox.checked && delivery_address) {
        try {
          await api(`/customers/${getCustomerId()}`, {
            method: 'PATCH',
            body: { address: delivery_address },
          });
        } catch { /* non-fatal — booking still goes through even if this fails */ }
      }

      const booking = await api('/bookings', {
        method: 'POST',
        body: {
          event_date, fulfillment_method, delivery_address, items, addons,
          delivery_fee: deliveryFee, terms_accepted: true, contact_number,
        },
      });
      // Fast-food-order-style confirmation: a big, unmissable "you're in the
      // queue" screen instead of a line of text buried under the button —
      // like getting a receipt with an order number after checkout.
      document.getElementById('kiosk-steps').classList.add('hidden');
      document.getElementById('kiosk-panel-3').innerHTML = `
        <div class="order-confirm">
          <div class="order-confirm-icon">✅</div>
          <h2>Request sent!</h2>
          <p class="muted">Booking <strong>#${booking.id}</strong> is now waiting for a quick, personal review — we'll reach out directly once it's confirmed.</p>
          <div class="order-confirm-total">
            <span>Total due</span>
            <span class="money">₱${booking.total_due}</span>
          </div>
          ${fulfillment_method === 'delivery'
            ? `<div class="order-confirm-total"><span>Deposit (once accepted)</span><span class="money">₱${booking.deposit_required}</span></div>`
            : `<div class="order-confirm-note">Pickup order — no deposit needed.</div>`}
          <p class="muted">Thanks! We'll call ${escapeHtml(booking.contact_number || contact_number)} to confirm your order before anything is charged or delivered — usually within 2–4 hours during business hours (Mon–Sat, 8am–6pm). If that's not the best number, let us know.</p>
          <div class="admin-contact-prompt">Need a faster answer? ${adminCallLink(`Call admin at ${ADMIN_PHONE_DISPLAY}`)}</div>
          ${bookingTimelineHtml(booking)}
          <div class="order-confirm-actions">
            <button type="button" class="primary" id="confirm-view-bookings">Track this booking →</button>
            <button type="button" class="nav-btn" id="confirm-book-another">Book something else</button>
          </div>
        </div>`;
      document.getElementById('confirm-view-bookings').addEventListener('click', () => document.getElementById('nav-mybookings').click());
      document.getElementById('confirm-book-another').addEventListener('click', () => document.getElementById('nav-book').click());
    } catch (err) {
      toast(err.message, 'error');
      // Waitlist offer (feature: "notify me if this frees up") — only
      // surfaces when the failure was specifically a stock shortfall on a
      // single item line (routes/bookings.js includes item_type_id on that
      // 409), not for other failures like a bad phone number or a network
      // error, where offering a waitlist button would just be confusing.
      if (err.data?.item_type_id && err.data?.available != null) {
        const shortfall = Number(err.data.requested) - Number(err.data.available);
        toast(
          `Want us to let you know if ${escapeHtml(err.data.item_type_name || 'this item')} frees up for ${event_date}? Tap "Join waitlist" below.`,
          'error'
        );
        const stack = document.getElementById('toast-stack');
        const waitlistToast = document.createElement('div');
        waitlistToast.className = 'toast';
        waitlistToast.innerHTML = `<button type="button" class="btn small" id="join-waitlist-btn">Join waitlist for ${escapeHtml(err.data.item_type_name || 'this item')}</button>`;
        stack.appendChild(waitlistToast);
        setTimeout(() => waitlistToast.remove(), 10000);
        document.getElementById('join-waitlist-btn').addEventListener('click', async (e) => {
          e.target.disabled = true;
          e.target.textContent = 'Joining…';
          try {
            await api('/waitlist', {
              method: 'POST',
              body: {
                item_type_id: err.data.item_type_id,
                event_date,
                quantity: Math.max(1, shortfall) || Number(err.data.requested),
              },
            });
            toast("You're on the waitlist — we'll let you know if it frees up.", 'ok');
            waitlistToast.remove();
          } catch (waitlistErr) {
            toast(waitlistErr.message, 'error');
            e.target.disabled = false;
            e.target.textContent = `Join waitlist for ${err.data.item_type_name || 'this item'}`;
          }
        });
      }
      // Only re-enable on failure — on success the panel above is replaced
      // with the confirmation screen, so there's no button left to re-enable.
      submitBtn.disabled = false;
      submitBtn.textContent = idleLabel;
    }
  });
}

async function renderMyBookings() {
  if (!state.user || state.user.role !== 'customer' || !getCustomerId()) {
    if (state.user?.role === 'customer') {
      showCustomerAccountPrompt();
      return;
    }
    app.innerHTML = state.portalSession
      ? `<div class="card"><p>Bookings here are for customer accounts. You're signed in to ${state.portalSession.label} — head to your dashboard to see bookings there.</p></div>`
      : `<div class="card"><p>Log in to see your bookings.</p></div>`;
    renderAccountForm();
    return;
  }

  app.innerHTML = `<div class="section-heading"><h2>My Bookings</h2></div><div id="bookings-list">Loading…</div>`;
  const bookingsList = document.getElementById('bookings-list');
  try {
    const bookings = await api('/bookings');
    if (!bookingsList.isConnected) return;
    // Only bother looking up the contact number if some booking will
    // actually need it for the "we'll call you" message below.
    const contactNumber = bookings.some(isAwaitingAdminReview) ? await getMyContactNumber() : null;
    bookingsList.innerHTML = bookings.length
      ? bookings.map(b => {
        const nextStepHtml = bookingNextStepHtml(b, contactNumber);
        return `
      <div class="card booking-card" data-booking-id="${b.id}">
        <div class="booking-card-head">
          <strong>${b.event_date}</strong>
          ${statusBadgeHtml(b.status)}
        </div>
        ${bookingTimelineHtml(b)}
        <div class="muted">Payment: ${b.payment_status} · Total due: <span class="money">₱${b.total_due ?? '—'}</span></div>
        <button class="secondary-btn booking-receipt-btn" data-booking-id="${b.id}">
          ${b.payment_status === 'paid' ? 'View receipt' : 'View quotation'}
        </button>
        ${['cancelled', 'rejected', 'completed'].includes(b.status) ? `
        <button class="secondary-btn book-again-btn" data-booking-id="${b.id}">Book again</button>` : ''}
        ${hasPaymentSummary(b) ? paymentSummaryHtml(b) : ''}
        ${nextStepHtml ? `<div class="muted-note ${nextStepHtml.className}" style="margin-top:10px;">${nextStepHtml.text}</div>` : ''}
        ${canSubmitPaymentProof(b) ? `
        <button class="secondary-btn submit-proof-btn" data-booking-id="${b.id}">Submit payment proof</button>
        <div class="proof-form" data-booking-id="${b.id}" style="display:none; margin-top:10px;">
          <label>Paid via</label>
          <select class="proof-method">
            <option value="gcash">GCash</option>
            <option value="maya">Maya</option>
            <option value="bank_transfer">Bank transfer</option>
          </select>
          <label>Amount paid (₱)</label>
          <input type="number" class="proof-amount" min="0" step="0.01" placeholder="e.g. ${b.fulfillment_method === 'delivery' ? (b.deposit_paid || '') : (b.total_due || '')}" />
          <label>Proof of payment (screenshot or PDF)</label>
          <input type="file" class="proof-file" accept="image/jpeg,image/png,image/webp,application/pdf" />
          <div class="proof-status muted" style="margin-top:6px;"></div>
          <div style="margin-top:8px; display:flex; gap:8px;">
            <button class="primary proof-submit-btn" data-booking-id="${b.id}">Submit</button>
            <button class="secondary-btn proof-cancel-btn" data-booking-id="${b.id}">Cancel</button>
          </div>
        </div>` : ''}
        ${canRequestChange(b) ? `
        <button class="secondary-btn request-change-btn" data-booking-id="${b.id}">Request a change</button>
        <div class="change-request-form" data-booking-id="${b.id}" style="display:none; margin-top:10px;">
          <label>What would you like to change?</label>
          <textarea class="change-request-text" placeholder="e.g. move the event to Sept 5, add 2 more chairs, update delivery address"></textarea>
          <div class="change-request-status muted" style="margin-top:6px;"></div>
          <div style="margin-top:8px; display:flex; gap:8px;">
            <button class="primary change-request-submit-btn" data-booking-id="${b.id}">Submit request</button>
            <button class="secondary-btn change-request-cancel-btn" data-booking-id="${b.id}">Cancel</button>
          </div>
        </div>` : ''}
        ${canReview(b) ? `
        <button class="secondary-btn leave-review-btn" data-booking-id="${b.id}">Leave a review</button>
        <div class="review-form" data-booking-id="${b.id}" style="display:none; margin-top:10px;">
          <label>Rating</label>
          <select class="review-rating">
            <option value="5">★★★★★ Excellent</option>
            <option value="4">★★★★☆ Good</option>
            <option value="3">★★★☆☆ Okay</option>
            <option value="2">★★☆☆☆ Not great</option>
            <option value="1">★☆☆☆☆ Poor</option>
          </select>
          <label>Comment (optional)</label>
          <textarea class="review-comment" placeholder="How was your rental experience?"></textarea>
          <div class="review-status muted" style="margin-top:6px;"></div>
          <div style="margin-top:8px; display:flex; gap:8px;">
            <button class="primary review-submit-btn" data-booking-id="${b.id}">Submit review</button>
            <button class="secondary-btn review-cancel-btn" data-booking-id="${b.id}">Cancel</button>
          </div>
        </div>` : ''}
      </div>`;
      }).join('')
    : `<div class="empty-state">
        <div class="empty-state-icon">🪑</div>
        <p><strong>No bookings yet</strong></p>
        <p class="muted">When you book tables and chairs, they'll show up here so you can track status and payment.</p>
        <button type="button" class="primary" id="empty-book-cta">Book now →</button>
      </div>`;
  } catch (err) {
    if (bookingsList.isConnected) {
      bookingsList.innerHTML = `<div class="card"><p class="muted">Could not load bookings — ${escapeHtml(err.message || 'please try again')}.</p></div>`;
    }
    return;
  }

  document.getElementById('empty-book-cta')?.addEventListener('click', () => document.getElementById('nav-book').click());

  document.querySelectorAll('.booking-receipt-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const booking = await api(`/bookings/${btn.dataset.bookingId}`);
        await openQuotationDocument({
          breakdown: breakdownFromBooking(booking),
          bookingRef: `#${booking.id}`,
          customerName: booking.customer_name,
          eventDate: booking.event_date,
          isReceipt: booking.payment_status === 'paid',
          amountPaid: booking.payment_status === 'paid' ? booking.deposit_paid || booking.total_due : null,
        });
      } catch (err) {
        toast(err.message || 'Could not load that booking.', 'error');
      }
    });
  });

  // "Book again" — re-order a past booking's exact items/add-ons without
  // retyping everything. Fetches the full booking (items + addons already
  // included by GET /bookings/:id), stashes it on `state`, then jumps to
  // the normal Book flow, which picks it up and pre-fills the cart (see
  // renderBook's use of state.rebookDraft below). Only the item lines,
  // add-ons, fulfillment method, and delivery address carry over — the
  // customer still picks a fresh event date and re-confirms everything,
  // since a past booking's date/pricing/status obviously can't be reused
  // as-is.
  document.querySelectorAll('.book-again-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const originalLabel = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Loading…';
      try {
        const booking = await api(`/bookings/${btn.dataset.bookingId}`);
        state.rebookDraft = {
          items: (booking.items || []).map((i) => ({ item_type_id: i.item_type_id, quantity: i.quantity })),
          addons: (booking.addons || []).map((a) => ({ addon_id: a.addon_id, quantity: a.quantity })),
          fulfillment_method: booking.fulfillment_method || 'pickup',
          delivery_address: booking.delivery_address || '',
        };
        document.getElementById('nav-book').click();
      } catch (err) {
        toast(err.message || 'Could not load that booking to re-order.', 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = originalLabel;
      }
    });
  });

  document.querySelectorAll('.submit-proof-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.bookingId;
      const form = document.querySelector(`.proof-form[data-booking-id="${id}"]`);
      if (form) form.style.display = form.style.display === 'none' ? 'block' : 'none';
    });
  });
  document.querySelectorAll('.proof-cancel-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const form = document.querySelector(`.proof-form[data-booking-id="${btn.dataset.bookingId}"]`);
      if (form) form.style.display = 'none';
    });
  });
  document.querySelectorAll('.proof-submit-btn').forEach((btn) => {
    btn.addEventListener('click', () => submitPaymentProof(btn.dataset.bookingId));
  });

  document.querySelectorAll('.request-change-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.bookingId;
      const form = document.querySelector(`.change-request-form[data-booking-id="${id}"]`);
      if (form) form.style.display = form.style.display === 'none' ? 'block' : 'none';
    });
  });
  document.querySelectorAll('.change-request-cancel-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const form = document.querySelector(`.change-request-form[data-booking-id="${btn.dataset.bookingId}"]`);
      if (form) form.style.display = 'none';
    });
  });
  document.querySelectorAll('.change-request-submit-btn').forEach((btn) => {
    btn.addEventListener('click', () => submitChangeRequest(btn.dataset.bookingId));
  });

  document.querySelectorAll('.leave-review-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.bookingId;
      const form = document.querySelector(`.review-form[data-booking-id="${id}"]`);
      if (form) form.style.display = form.style.display === 'none' ? 'block' : 'none';
    });
  });
  document.querySelectorAll('.review-cancel-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const form = document.querySelector(`.review-form[data-booking-id="${btn.dataset.bookingId}"]`);
      if (form) form.style.display = 'none';
    });
  });
  document.querySelectorAll('.review-submit-btn').forEach((btn) => {
    btn.addEventListener('click', () => submitReview(btn.dataset.bookingId));
  });
}

// Submits a free-text change request against one of the customer's own
// bookings (POST /change-requests — admin reviews and applies it by hand,
// same as they already do over chat/SMS today).
async function submitChangeRequest(bookingId) {
  const form = document.querySelector(`.change-request-form[data-booking-id="${bookingId}"]`);
  const statusEl = form.querySelector('.change-request-status');
  const textEl = form.querySelector('.change-request-text');
  const submitBtn = form.querySelector('.change-request-submit-btn');

  const requested_changes = textEl.value.trim();
  if (!requested_changes) {
    statusEl.textContent = 'Please describe the change you\'d like.';
    return;
  }

  submitBtn.disabled = true;
  statusEl.textContent = 'Submitting…';
  try {
    await api('/change-requests', { method: 'POST', body: { booking_id: Number(bookingId), requested_changes } });
    statusEl.textContent = 'Request submitted — we\'ll get back to you shortly.';
    setTimeout(() => renderMyBookings(), 1200);
  } catch (err) {
    statusEl.textContent = err.message || 'Could not submit your request — please try again.';
    submitBtn.disabled = false;
  }
}

// Submits a rating/comment for a completed booking (POST /loyalty/reviews).
async function submitReview(bookingId) {
  const form = document.querySelector(`.review-form[data-booking-id="${bookingId}"]`);
  const statusEl = form.querySelector('.review-status');
  const ratingEl = form.querySelector('.review-rating');
  const commentEl = form.querySelector('.review-comment');
  const submitBtn = form.querySelector('.review-submit-btn');

  submitBtn.disabled = true;
  statusEl.textContent = 'Submitting…';
  try {
    await api('/loyalty/reviews', {
      method: 'POST',
      body: { booking_id: Number(bookingId), rating: Number(ratingEl.value), comment: commentEl.value.trim() || null },
    });
    statusEl.textContent = 'Thanks for your review!';
    setTimeout(() => renderMyBookings(), 1200);
  } catch (err) {
    statusEl.textContent = err.message || 'Could not submit your review — please try again.';
    submitBtn.disabled = false;
  }
}

// A customer can only submit proof of payment once admin has confirmed
// the booking — the server enforces this too (routes/payments.js POST
// /proof and routes/bookings.js PATCH /:id/payment both reject with 409
// otherwise), this just keeps the button from ever showing up for a
// booking that isn't eligible yet.
function canSubmitPaymentProof(b) {
  return b.payment_status === 'unpaid' && ['confirmed', 'ongoing'].includes(b.status);
}

// Once admin has approved a booking (PATCH /bookings/:id/review — the
// "confirm with payment details" step), the booking record itself carries
// a snapshot of the QR/account details and the finalized total — see
// migration 023. We deliberately read those snapshot fields off `b` here
// rather than calling GET /settings/payment-qr-codes live, so what the
// customer sees can't change out from under them mid-payment if admin
// edits or retires that QR code afterward.
function hasPaymentSummary(b) {
  return ['confirmed', 'ongoing', 'completed'].includes(b.status) && !!b.payment_qr_image_url;
}

function bookingNextStepHtml(b, contactNumber) {
  if (isAwaitingAdminReview(b)) {
    return {
      className: 'payment-pending-note',
      text: `Your request is being reviewed. Our team will call you${contactNumber ? ` at ${escapeHtml(contactNumber)}` : ''} to confirm before any payment is needed. Need a faster answer? ${adminCallLink(`Call admin at ${ADMIN_PHONE_DISPLAY}`)}`,
    };
  }
  if (b.status === 'rejected') {
    return {
      className: 'rejection-note',
      text: `We're not able to move forward with this booking.${b.rejection_note ? ` ${escapeHtml(b.rejection_note)}` : ''} If you have questions or believe this was a mistake, feel free to reach out to us directly.`,
    };
  }
  if (b.payment_status === 'pending_verification') {
    return {
      className: 'payment-pending-note',
      text: 'Payment proof received. Our team will verify it manually before marking the payment as paid.',
    };
  }
  if (b.payment_status === 'refund_pending') {
    return {
      className: 'rejection-note',
      text: 'A refund is in progress for this booking. We will update you once it has been processed.',
    };
  }
  if (b.payment_status === 'refunded') {
    return {
      className: 'payment-pending-note',
      text: 'This booking has been refunded and settled.',
    };
  }
  if (b.payment_rejection_note) {
    return {
      className: 'rejection-note',
      text: `Payment proof was not accepted: ${escapeHtml(b.payment_rejection_note)} Please submit a clearer proof or contact us.`,
    };
  }
  if (canSubmitPaymentProof(b)) {
    return {
      className: 'payment-pending-note',
      text: 'Your booking is confirmed. Send the payment proof to complete this reservation and we will confirm it on our end.',
    };
  }
  if (b.payment_status === 'paid') {
    return {
      className: 'payment-pending-note',
      text: 'Payment received and confirmed. Your receipt is ready to view above.',
    };
  }
  return null;
}

function paymentSummaryHtml(b) {
  const subtotal = Number(b.subtotal || 0);
  const deliveryFee = Number(b.delivery_fee || 0);
  const laborFee = Number(b.labor_fee || 0);
  const total = Number(b.total_due || 0);
  return `
    <div class="payment-summary" style="margin-top:10px; padding:12px; border:1px solid var(--line); border-radius:var(--radius-sm); background:var(--court);">
      <strong>Payment details</strong>
      <div class="muted" style="margin-top:6px;">Item subtotal: <span class="money">₱${formatPeso(subtotal)}</span></div>
      ${b.fulfillment_method === 'delivery' ? `<div class="muted">Delivery charge: <span class="money">₱${formatPeso(deliveryFee)}</span></div>` : ''}
      ${laborFee > 0 ? `<div class="muted">Labor fee: <span class="money">₱${formatPeso(laborFee)}</span></div>` : ''}
      <div style="margin-top:4px;"><strong>Grand total: <span class="money">₱${formatPeso(total)}</span></strong></div>
      <div style="margin-top:10px; display:flex; gap:12px; align-items:flex-start; flex-wrap:wrap;">
        <img src="${b.payment_qr_image_url}" alt="${escapeHtml(b.payment_qr_provider || 'Payment')} QR code" style="width:120px; height:120px; object-fit:contain; background:var(--panel); border:1px solid var(--line); border-radius:var(--radius-sm);" />
        <div>
          <div><strong>${escapeHtml(b.payment_qr_provider || 'Send payment to')}</strong></div>
          ${b.payment_qr_account_name ? `<div>${escapeHtml(b.payment_qr_account_name)}</div>` : ''}
          ${b.payment_qr_account_number ? `<div class="muted">${escapeHtml(b.payment_qr_account_number)}</div>` : ''}
        </div>
      </div>
    </div>`;
}

// While a booking is still awaiting admin action, there's nothing to pay
// yet — show a status message instead of a payment button.
function isAwaitingAdminReview(b) {
  return ['inquiry', 'pending_review'].includes(b.status);
}

// The "we'll call you at [phone]" message below needs the customer's own
// contact number. Cached after the first lookup so rendering N bookings
// doesn't fire N requests; cleared on logout via clearSession() below.
let cachedMyContactNumber;
async function getMyContactNumber() {
  if (cachedMyContactNumber !== undefined) return cachedMyContactNumber;
  try {
    const customerId = getCustomerId();
    const customer = customerId ? await api(`/customers/${customerId}`) : null;
    cachedMyContactNumber = customer?.contact_number || null;
  } catch {
    cachedMyContactNumber = null;
  }
  return cachedMyContactNumber;
}

// A customer can ask to change a booking any time before it's finished —
// mirrors the server-side check in routes/change-requests.js.
function canRequestChange(b) {
  return ['inquiry', 'pending_review', 'confirmed', 'ongoing'].includes(b.status);
}
function canReview(b) {
  return b.status === 'completed';
}

// Uploads the customer's proof-of-payment file (POST /payments/proof —
// returns an internal file_ref, never a public URL) and then attaches that
// ref to the booking (PATCH /bookings/:id/payment), same two-step flow the
// admin side already relies on for viewing proofs. Both steps are only
// reachable once the booking's status is already 'confirmed' or later
// (canSubmitPaymentProof gates the button; the server re-checks and 409s
// either call otherwise) — payment happens after admin approval, not
// before.
async function submitPaymentProof(bookingId) {
  const form = document.querySelector(`.proof-form[data-booking-id="${bookingId}"]`);
  const statusEl = form.querySelector('.proof-status');
  const fileInput = form.querySelector('.proof-file');
  const amountInput = form.querySelector('.proof-amount');
  const methodSelect = form.querySelector('.proof-method');
  const submitBtn = form.querySelector('.proof-submit-btn');

  const file = fileInput.files[0];
  if (!file) {
    statusEl.textContent = 'Please attach a screenshot or PDF of your payment first.';
    return;
  }

  submitBtn.disabled = true;
  statusEl.textContent = 'Uploading…';

  try {
    const uploadForm = new FormData();
    uploadForm.append('file', file);
    uploadForm.append('booking_id', bookingId);
    const uploadRes = await fetch(API + '/payments/proof', {
      method: 'POST',
      headers: { ...authHeaders() },
      body: uploadForm,
    });
    if (!uploadRes.ok) {
      const err = await uploadRes.json().catch(() => ({}));
      throw new Error(err.error || 'Could not upload the file.');
    }
    const { file_ref } = await uploadRes.json();

    const amount = amountInput.value ? Number(amountInput.value) : null;
    try {
      await api(`/bookings/${bookingId}/payment`, {
        method: 'PATCH',
        body: {
          proof_of_payment_url: file_ref,
          deposit_paid: amount,
          payment_method: methodSelect.value,
        },
      });
    } catch (attachError) {
      await fetch(`/payments/proof/${encodeURIComponent(file_ref)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ booking_id: bookingId }),
      }).catch(() => {});
      throw attachError;
    }

    statusEl.textContent = 'Payment proof submitted — we\'ll review it and confirm shortly.';
    setTimeout(() => renderMyBookings(), 1200);
  } catch (err) {
    statusEl.textContent = err.message || 'Could not submit payment proof — please try again.';
    submitBtn.disabled = false;
  }
}

// Login and Create Account live in their own tabs (rather than stacked
// on the same page) so returning guests aren't scanning past a whole
// registration form just to sign in, and vice versa. Switching tabs is
// a simple show/hide with a fade-in, no page reload.
function renderAccountForm() {
  const wrapper = document.createElement('div');
  wrapper.className = 'card view-fade';

  // Already signed in — just on a different portal (see getPortalSession
  // above). Send them back to their dashboard instead of a login form,
  // since they're not logged out at all.
  if (!state.user && state.portalSession) {
    const p = state.portalSession;
    wrapper.innerHTML = `
      <p>You're already signed in as <strong>${escapeHtml(p.user.name || p.user.email)}</strong> on ${escapeHtml(p.label)}.</p>
      <p class="muted-note">This is the customer-facing site, so it can't show that session here.</p>
      <button class="primary" id="go-dashboard-btn">Go to my dashboard</button>
    `;
    app.appendChild(wrapper);
    document.getElementById('go-dashboard-btn').addEventListener('click', () => {
      window.location.href = p.path;
    });
    return;
  }

  wrapper.innerHTML = state.user ? `
    <p>Signed in as <strong>${escapeHtml(displayNameFor(state.user))}</strong> ${verifiedBadge(state.user)}
       ${state.user.username || state.user.name ? `<span class="muted-note">(${escapeHtml(state.user.email)})</span>` : ''}
       — ${escapeHtml(state.user.role)}</p>
    <button class="primary" id="logout-btn">Log out</button>
  ` : `
    <div class="auth-tabs" id="auth-tabs">
      <button type="button" class="auth-tab active" id="tab-login">Log In</button>
      <button type="button" class="auth-tab" id="tab-register">Create Account</button>
    </div>

    <div id="login-panel" class="auth-panel active view-fade">
      <h3>Welcome back</h3>
      <p class="muted-note">Log in to book items and check your bookings.</p>
      <label>Email</label><input type="email" id="login-email" autocomplete="username" />
      <label>Password</label>
      <div class="password-field">
        <input type="password" id="login-password" autocomplete="current-password" />
        <button type="button" class="password-toggle-btn" data-target="login-password" aria-label="Show password">&#128065;</button>
      </div>
      <div class="login-links"><a id="show-forgot">Forgot password?</a></div>
      <button class="primary" id="login-btn">Log in</button>
      <div class="form-error hidden" id="login-error"></div>
    </div>

    <div id="register-panel" class="auth-panel">
      <h3>New here? Let's get you set up</h3>
      <p class="muted-note">Create a free account to start booking.</p>
      <label>Name</label><input type="text" id="reg-name" autocomplete="name" />
      <label>Email</label><input type="email" id="reg-email" autocomplete="email" />
      <label>Contact number</label><input type="text" id="reg-contact" autocomplete="tel" />
      <label>Password</label>
      <div class="password-field">
        <input type="password" id="reg-password" autocomplete="new-password" minlength="8" />
        <button type="button" class="password-toggle-btn" data-target="reg-password" aria-label="Show password">&#128065;</button>
      </div>
      <p class="hint-note">At least 8 characters.</p>
      <div id="register-captcha"></div>
      <button class="primary" id="register-btn">Create account</button>
      <div class="form-error hidden" id="register-error"></div>
      <div class="form-success hidden" id="register-success"></div>
    </div>

    <div id="forgot-panel" class="auth-panel">
      <h3>Reset your password</h3>
      <p class="muted-note">Enter your account email and we'll send you a link to reset your password.</p>
      <label>Email</label><input type="email" id="forgot-email" autocomplete="username" />
      <button class="primary" id="forgot-btn">Send reset link</button>
      <div class="form-error hidden" id="forgot-error"></div>
      <div class="form-success hidden" id="forgot-success"></div>
      <div class="login-links centered"><a id="back-to-login">Back to login</a></div>
    </div>`;
  app.appendChild(wrapper);

  if (state.user) {
    document.getElementById('logout-btn').addEventListener('click', async () => {
      try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
      clearSession();
      renderView('browse');
    });
    return;
  }

  // ---------- Anti-bot captcha on the register form ----------
  // Only rendered if the server has HCAPTCHA_SITE_KEY configured (see
  // GET /auth/config) — keeps this a purely additive, zero-config-required
  // feature on installs that haven't set up hCaptcha yet.
  let captchaWidgetId = null;
  (async () => {
    try {
      const { captchaSiteKey } = await api('/auth/config');
      if (!captchaSiteKey) return;
      if (!document.getElementById('hcaptcha-script')) {
        const script = document.createElement('script');
        script.id = 'hcaptcha-script';
        script.src = 'https://js.hcaptcha.com/1/api.js';
        script.async = true;
        script.defer = true;
        document.head.appendChild(script);
      }
      const renderWhenReady = () => {
        if (window.hcaptcha && document.getElementById('register-captcha')) {
          captchaWidgetId = window.hcaptcha.render('register-captcha', { sitekey: captchaSiteKey });
        } else {
          setTimeout(renderWhenReady, 200);
        }
      };
      renderWhenReady();
    } catch {
      // Config fetch failing shouldn't block the rest of the auth view —
      // registration just falls back to uncaptcha'd (server still applies
      // whatever it's configured to require).
    }
  })();

  // ---------- Show/hide password ----------
  wrapper.querySelectorAll('.password-toggle-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      const nowShowing = input.type === 'password';
      input.type = nowShowing ? 'text' : 'password';
      btn.innerHTML = nowShowing ? '&#128584;' : '&#128065;';
      btn.setAttribute('aria-label', nowShowing ? 'Hide password' : 'Show password');
    });
  });

  // Runs an async click handler with the button disabled + its label
  // swapped to a "…ing" state while in flight, so a slow connection can't
  // be mistaken for a dead button and mashed into a duplicate submission.
  // Shows failures inline (in the panel) instead of a jarring alert().
  function wireSubmit(btn, errorEl, busyLabel, fn) {
    const idleLabel = btn.textContent;
    btn.addEventListener('click', async () => {
      errorEl.classList.add('hidden');
      btn.disabled = true;
      btn.textContent = busyLabel;
      try {
        await fn();
      } catch (err) {
        errorEl.textContent = err.message || 'Something went wrong — please try again.';
        errorEl.classList.remove('hidden');
      } finally {
        btn.disabled = false;
        btn.textContent = idleLabel;
      }
    });
  }

  const tabLogin = document.getElementById('tab-login');
  const tabRegister = document.getElementById('tab-register');
  const authTabs = document.getElementById('auth-tabs');
  const loginPanel = document.getElementById('login-panel');
  const registerPanel = document.getElementById('register-panel');
  const forgotPanel = document.getElementById('forgot-panel');

  function showTab(which) {
    const showingLogin = which === 'login';
    tabLogin.classList.toggle('active', showingLogin);
    tabRegister.classList.toggle('active', !showingLogin);
    loginPanel.classList.toggle('active', showingLogin);
    registerPanel.classList.toggle('active', !showingLogin);
    forgotPanel.classList.remove('active');
    authTabs.classList.remove('hidden');
    // Restart the fade-in animation on whichever panel just became visible.
    const shown = showingLogin ? loginPanel : registerPanel;
    shown.classList.remove('view-fade');
    void shown.offsetWidth; // force reflow so the animation replays
    shown.classList.add('view-fade');
  }
  tabLogin.addEventListener('click', () => showTab('login'));
  tabRegister.addEventListener('click', () => showTab('register'));

  document.getElementById('show-forgot').addEventListener('click', () => {
    authTabs.classList.add('hidden');
    loginPanel.classList.remove('active');
    registerPanel.classList.remove('active');
    forgotPanel.classList.add('active');
    document.getElementById('forgot-error').classList.add('hidden');
    document.getElementById('forgot-success').classList.add('hidden');
  });
  document.getElementById('back-to-login').addEventListener('click', () => showTab('login'));

  wireSubmit(document.getElementById('login-btn'), document.getElementById('login-error'), 'Logging in…', async () => {
    const data = await api('/auth/login', {
      method: 'POST',
      body: { email: document.getElementById('login-email').value, password: document.getElementById('login-password').value },
    });
    if (data.user.role !== 'customer') {
      redirectToRolePortal(data);
      return;
    }
    setSession(data);
    if (returnToLayoutDesigner()) return;
    // Land the customer straight in the ordering module (kiosk catalog +
    // booking wizard) rather than the marketing landing page — this is
    // the "different module" a signed-in customer actually needs.
    setActiveSidebar('nav-book');
    pageTitleEl.textContent = 'Book Now';
    renderView('book');
  });

  wireSubmit(document.getElementById('register-btn'), document.getElementById('register-error'), 'Creating account…', async () => {
    const email = document.getElementById('reg-email').value;
    const password = document.getElementById('reg-password').value;
    try {
      await api('/auth/register', {
        method: 'POST',
        body: {
          name: document.getElementById('reg-name').value,
          email,
          contact_number: document.getElementById('reg-contact').value,
          password,
          h_captcha_token: (captchaWidgetId !== null && window.hcaptcha) ? window.hcaptcha.getResponse(captchaWidgetId) : undefined,
        },
      });
    } catch (err) {
      // A captcha token is single-use — reset the widget so a retry (e.g.
      // after fixing a duplicate-email error) doesn't just resubmit the
      // same already-consumed token and fail again for an unrelated reason.
      if (captchaWidgetId !== null && window.hcaptcha) window.hcaptcha.reset(captchaWidgetId);
      throw err;
    }
    const successEl = document.getElementById('register-success');
    successEl.textContent = 'Account created! Signing you in…';
    successEl.classList.remove('hidden');
    // The register endpoint just creates the account and doesn't issue a
    // session, so immediately log the customer in with the credentials
    // they just typed — no reason to make them retype anything or switch
    // tabs manually.
    try {
      const data = await api('/auth/login', { method: 'POST', body: { email, password } });
      setSession(data);
      if (returnToLayoutDesigner()) return;
      setActiveSidebar('nav-book');
      pageTitleEl.textContent = 'Book Now';
      renderView('book');
    } catch (err) {
      // Account was created fine even if this auto-login step fails (e.g.
      // a slow connection) — fall back to the old behavior instead of
      // leaving the user stuck on an error after a successful signup.
      setTimeout(() => { successEl.classList.add('hidden'); showTab('login'); }, 1200);
    }
  });

  wireSubmit(document.getElementById('forgot-btn'), document.getElementById('forgot-error'), 'Sending…', async () => {
    const data = await api('/auth/forgot-password', {
      method: 'POST',
      body: { email: document.getElementById('forgot-email').value },
    });
    const successEl = document.getElementById('forgot-success');
    successEl.textContent = data.message;
    successEl.classList.remove('hidden');
    document.getElementById('forgot-btn').classList.add('hidden');
  });
}

// ---------- Customer Account Dashboard ----------
//
// A logged-in customer's "Account" tab used to just say "Signed in as
// x@y.com — Log out". Everything below builds it out into a real
// dashboard, scoped to exactly what a customer should be able to see and
// do — never the admin's inventory/earnings/customer-risk-flag view. It's
// a tabbed sub-area rather than one long page: Overview, Availability &
// Calendar (materials + date/time browsing), Rewards, Notifications, and
// Profile & Settings (their own contact info, password, and account
// deletion under RA 10173 — see routes/customers.js DELETE /:id).

const DASH_TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'availability', label: 'Availability & Calendar' },
  { id: 'rewards', label: 'Rewards' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'profile', label: 'Profile & Settings' },
];

async function renderCustomerDashboard() {
  if (!getCustomerId()) {
    showCustomerAccountPrompt();
    return;
  }

  app.innerHTML = `
    <div class="section-heading"><h2>Your Dashboard</h2></div>
    <div class="dash-tabs">
      ${DASH_TABS.map(t => `<button type="button" class="dash-tab${t.id === state.dashboardTab ? ' active' : ''}" data-tab="${t.id}">${t.label}</button>`).join('')}
    </div>
    <div id="dash-panel">Loading…</div>
  `;
  document.querySelectorAll('.dash-tab').forEach(btn => {
    btn.addEventListener('click', () => switchDashTab(btn.dataset.tab));
  });
  await renderDashPanel();
}

function switchDashTab(tab) {
  state.dashboardTab = tab;
  document.querySelectorAll('.dash-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  renderDashPanel();
}

async function renderDashPanel() {
  const panel = document.getElementById('dash-panel');
  panel.innerHTML = 'Loading…';
  try {
    if (state.dashboardTab === 'availability') await renderDashAvailability(panel);
    else if (state.dashboardTab === 'rewards') await renderDashRewards(panel);
    else if (state.dashboardTab === 'notifications') await renderDashNotifications(panel);
    else if (state.dashboardTab === 'profile') await renderDashProfile(panel);
    else await renderDashOverview(panel);
  } catch (err) {
    panel.innerHTML = `<div class="card"><p class="muted">Could not load this section — ${escapeHtml(err.message || 'please try again')}.</p></div>`;
    return;
  }
  panel.classList.remove('view-fade');
  void panel.offsetWidth; // force reflow so the fade-in animation replays
  panel.classList.add('view-fade');
}

const ACTIVE_BOOKING_STATUSES = ['inquiry', 'pending_review', 'confirmed', 'ongoing'];

async function renderDashOverview(panel) {
  const customerId = getCustomerId();
  if (!customerId) return showCustomerAccountPrompt();
  const [customer, bookings, vouchers, notifications, drafts] = await Promise.all([
    api(`/customers/${customerId}`),
    api('/bookings'),
    api(`/loyalty/vouchers/${customerId}`).catch(() => []),
    api('/settings/notifications').catch(() => []),
    api('/bookings/drafts').catch(() => []),
  ]);

  const active = bookings.filter(b => ACTIVE_BOOKING_STATUSES.includes(b.status));
  const upcoming = active.slice().sort((a, b) => new Date(a.event_date) - new Date(b.event_date))[0];
  const unreadCount = notifications.filter(n => !n.is_read).length;
  const todayStr = new Date().toISOString().slice(0, 10);
  const activeVoucherCount = vouchers.filter(v => !v.is_used && v.expires_at >= todayStr).length;

  panel.innerHTML = `
    <p class="muted-note" style="margin-bottom:16px;">Welcome back, <strong>${escapeHtml(customer.username || customer.name)}</strong> ${verifiedBadge(state.user)}.</p>

    <div class="dash-stat-row">
      <div class="stat-card"><div class="label">Total bookings</div><div class="value">${bookings.length}</div></div>
      <div class="stat-card"><div class="label">Active bookings</div><div class="value">${active.length}</div></div>
      <div class="stat-card"><div class="label">Completed bookings</div><div class="value good">${customer.loyalty_count}</div></div>
      <div class="stat-card"><div class="label">Active vouchers</div><div class="value good">${activeVoucherCount}</div></div>
      <div class="stat-card"><div class="label">Saved drafts</div><div class="value${drafts.length ? ' pending' : ''}">${drafts.length}</div></div>
      <div class="stat-card"><div class="label">Unread notifications</div><div class="value${unreadCount ? ' pending' : ''}">${unreadCount}</div></div>
    </div>

    <div class="section-heading"><h3>Next up</h3></div>
    ${upcoming ? `
    <div class="card booking-card">
      <div class="booking-card-head"><strong>${upcoming.event_date}</strong>${statusBadgeHtml(upcoming.status)}</div>
      ${bookingTimelineHtml(upcoming)}
      <div class="muted">Payment: ${upcoming.payment_status} · Total due: <span class="money">₱${upcoming.total_due ?? '—'}</span></div>
    </div>` : `
    <div class="card"><p class="muted">No upcoming bookings yet — ready to plan your next event?</p></div>`}

    <div class="section-heading"><h3>Quick actions</h3></div>
    <div class="dash-actions">
      <button class="primary" id="dash-book-now">Book items</button>
      <button class="secondary" id="dash-check-avail">Check availability &amp; calendar</button>
      <button class="nav-btn" id="dash-view-bookings">View all bookings</button>
    </div>
  `;

  document.getElementById('dash-book-now').addEventListener('click', () => document.getElementById('nav-book').click());
  document.getElementById('dash-view-bookings').addEventListener('click', () => document.getElementById('nav-mybookings').click());
  document.getElementById('dash-check-avail').addEventListener('click', () => switchDashTab('availability'));
}

// ---------- Reusable month-view availability calendar ----------
//
// A real Sun–Sat calendar grid (not just a scrolling strip) for "what's
// still free, and when." Backed by GET /inventory/availability, which —
// as of the open-ended-holds fix — correctly keeps an item marked
// unavailable for every date from today onward for as long as an
// 'ongoing' booking holding it hasn't been marked 'completed' by an
// admin (i.e. materials recalled/collected back into inventory), instead
// of quietly showing it free again just because its originally-scheduled
// end date passed. So this calendar is always a live, physically-accurate
// picture of remaining stock, day by day — not a static schedule.
//
// Used both on the logged-in dashboard's "Availability & Calendar" tab
// and on the public Browse page, so guests can check dates before ever
// creating an account.
function initMonthCalendar({ idPrefix, itemTypeId, onDayClick }) {
  const cursor = (() => {
    const t = new Date();
    return { year: t.getFullYear(), month: t.getMonth() }; // month is 0-indexed
  })();
  let currentItemTypeId = itemTypeId;

  async function render() {
    const label = document.getElementById(`${idPrefix}-label`);
    const grid = document.getElementById(`${idPrefix}-grid`);
    if (!label || !grid) return;

    label.textContent = new Date(cursor.year, cursor.month, 1)
      .toLocaleDateString('en-PH', { month: 'long', year: 'numeric' });
    grid.innerHTML = '<p class="muted" style="grid-column:1/-1;">Loading availability…</p>';

    const daysInMonth = new Date(cursor.year, cursor.month + 1, 0).getDate();
    const leadingBlanks = new Date(cursor.year, cursor.month, 1).getDay(); // 0 = Sun
    const todayStr = new Date().toISOString().slice(0, 10);

    const dates = [];
    for (let d = 1; d <= daysInMonth; d++) {
      dates.push(new Date(cursor.year, cursor.month, d).toISOString().slice(0, 10));
    }

    const results = await Promise.all(dates.map((date) => {
      if (date < todayStr) return Promise.resolve({ date, available: null, past: true });
      return api(`/inventory/availability?item_type_id=${currentItemTypeId}&start_date=${date}&end_date=${date}`)
        .then((r) => ({ date, available: r.available, past: false }))
        .catch(() => ({ date, available: null, past: false }));
    }));

    const cells = [];
    for (let i = 0; i < leadingBlanks; i++) cells.push('<div class="cal-day empty"></div>');
    results.forEach((r) => {
      const dom = Number(r.date.slice(-2));
      const isToday = r.date === todayStr;
      if (r.past) {
        cells.push(`<div class="cal-day past"><span class="cal-dom">${dom}</span></div>`);
        return;
      }
      const cls = r.available == null ? '' : r.available <= 0 ? 'none' : r.available <= 3 ? 'low' : 'ok';
      cells.push(`<button type="button" class="cal-day ${cls}${isToday ? ' today' : ''}" data-date="${r.date}" title="${r.available == null ? 'Could not check' : r.available + ' available'}">
        <span class="cal-dom">${dom}</span>
        <span class="cal-count">${r.available == null ? '—' : r.available}</span>
      </button>`);
    });
    grid.innerHTML = cells.join('');

    grid.querySelectorAll('.cal-day:not(.empty):not(.past)').forEach((btn) => {
      btn.addEventListener('click', () => {
        const count = Number(btn.querySelector('.cal-count')?.textContent) || 0;
        onDayClick && onDayClick(btn.dataset.date, count);
      });
    });
  }

  document.getElementById(`${idPrefix}-prev`)?.addEventListener('click', () => {
    cursor.month -= 1;
    if (cursor.month < 0) { cursor.month = 11; cursor.year -= 1; }
    render();
  });
  document.getElementById(`${idPrefix}-next`)?.addEventListener('click', () => {
    cursor.month += 1;
    if (cursor.month > 11) { cursor.month = 0; cursor.year += 1; }
    render();
  });

  render();

  return {
    setItemTypeId(id) { currentItemTypeId = id; render(); },
  };
}

function monthCalendarSkeleton(idPrefix) {
  const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  return `
    <div class="cal-month-head">
      <button type="button" class="btn small" id="${idPrefix}-prev" aria-label="Previous month">‹</button>
      <strong id="${idPrefix}-label"></strong>
      <button type="button" class="btn small" id="${idPrefix}-next" aria-label="Next month">›</button>
    </div>
    <div class="cal-weekday-row">${weekdays.map((d) => `<span>${d}</span>`).join('')}</div>
    <div class="cal-grid-month" id="${idPrefix}-grid">Loading…</div>
    <div class="cal-legend">
      <span class="cal-legend-item ok">Plenty available</span>
      <span class="cal-legend-item low">Low stock</span>
      <span class="cal-legend-item none">Fully booked</span>
    </div>
  `;
}

// Materials/date browsing, scoped to the customer's own dashboard —
// pick an item, see a full month calendar of remaining stock, and tap a
// free day to jump straight into Book Now with that date already filled in.
async function renderDashAvailability(panel) {
  if (!state.itemTypes.length) state.itemTypes = await api('/inventory/item-types');

  if (!state.itemTypes.length) {
    panel.innerHTML = `<div class="card"><p class="muted">No items are set up to check yet.</p></div>`;
    return;
  }

  panel.innerHTML = `
    <p class="muted-note">Check what's free before you book — pick an item, browse month to month, then tap a day to start a booking for it.</p>
    <div class="card">
      <label>Item</label>
      <select id="dash-avail-item">${state.itemTypes.map(it => `<option value="${it.id}">${escapeHtml(it.name)}</option>`).join('')}</select>
      ${monthCalendarSkeleton('dash-cal')}
    </div>
  `;

  const select = document.getElementById('dash-avail-item');
  const cal = initMonthCalendar({
    idPrefix: 'dash-cal',
    itemTypeId: select.value,
    onDayClick: (date) => {
      sessionStorage.setItem('prefill_book_date', date);
      document.getElementById('nav-book').click();
    },
  });
  select.addEventListener('change', () => cal.setItemTypeId(select.value));
}

const LOYALTY_TIERS = [3, 5, 10];

async function renderDashRewards(panel) {
  const customerId = getCustomerId();
  if (!customerId) return showCustomerAccountPrompt();
  const [customer, vouchers] = await Promise.all([
    api(`/customers/${customerId}`),
    api(`/loyalty/vouchers/${customerId}`),
  ]);

  const nextTier = LOYALTY_TIERS.find(t => t > customer.loyalty_count);
  const progressPct = nextTier ? Math.min(100, Math.round((customer.loyalty_count / nextTier) * 100)) : 100;
  const todayStr = new Date().toISOString().slice(0, 10);

  panel.innerHTML = `
    <div class="card">
      <p class="muted-note">Completed bookings: <strong>${customer.loyalty_count}</strong></p>
      ${nextTier ? `
        <div class="loyalty-bar"><div class="loyalty-bar-fill" style="width:${progressPct}%"></div></div>
        <p class="muted">${nextTier - customer.loyalty_count} more completed booking${nextTier - customer.loyalty_count === 1 ? '' : 's'} to your next reward at booking #${nextTier}.</p>
      ` : `<p class="muted">You've unlocked every reward tier — thank you for being a long-time customer!</p>`}
    </div>

    <div class="section-heading"><h3>Your vouchers</h3></div>
    ${vouchers.length ? `<div class="voucher-grid">${vouchers.map(v => {
      const expired = v.expires_at < todayStr;
      const voucherState = v.is_used ? 'used' : expired ? 'expired' : 'active';
      const label = voucherState === 'active' ? 'Ready to use' : voucherState === 'used' ? 'Already used' : 'Expired';
      return `<div class="voucher-chip ${voucherState}">
        <div class="voucher-code">${escapeHtml(v.code)}</div>
        <div class="voucher-detail">${v.discount_percent}% off · expires ${v.expires_at}</div>
        <div class="voucher-state">${label}</div>
      </div>`;
    }).join('')}</div>` : `<div class="card"><p class="muted">No vouchers yet — they're earned automatically at your 3rd, 5th, and 10th completed booking, and can be mentioned to us when you book.</p></div>`}
  `;
}

async function renderDashNotifications(panel) {
  const notifications = await api('/settings/notifications');

  panel.innerHTML = notifications.length ? `<div class="notif-list">${notifications.map(n => `
    <div class="notif-item${n.is_read ? '' : ' unread'}">
      <div class="notif-msg">${escapeHtml(n.message)}</div>
      <div class="notif-meta">
        <span class="muted">${new Date(n.created_at).toLocaleString('en-PH')}</span>
        ${n.is_read ? '' : `<button type="button" class="secondary-btn notif-read-btn" data-id="${n.id}">Mark read</button>`}
      </div>
    </div>`).join('')}</div>` : `<div class="card"><p class="muted">No notifications yet — you'll see booking updates and reward alerts here.</p></div>`;

  panel.querySelectorAll('.notif-read-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/settings/notifications/${btn.dataset.id}/read`, { method: 'PATCH' });
        renderDashNotifications(panel);
      } catch (err) { toast(err.message || 'Could not mark this as read.', 'error'); }
    });
  });
}

// Only the fields a customer is allowed to touch on their own profile —
// risk_flag/internal_notes are admin-only and simply aren't rendered here;
// PATCH /customers/:id server-side strips them from a non-admin body too,
// so this is a UX convenience, not the real enforcement boundary.
async function renderDashProfile(panel) {
  const customerId = getCustomerId();
  if (!customerId) return showCustomerAccountPrompt();
  const customer = await api(`/customers/${customerId}`);

  panel.innerHTML = `
    <div class="card">
      <h3>Profile picture</h3>
      <div class="profile-picture-editor">
        ${avatarHtml(state.user.profile_picture_url, displayNameFor(state.user), 'lg')}
        <div class="profile-picture-actions">
          <input type="file" id="prof-pic-input" accept="image/jpeg,image/png,image/webp" />
          <button type="button" class="secondary-btn" id="prof-pic-upload-btn">Upload new picture</button>
          ${state.user.profile_picture_url ? `<button type="button" class="link-btn" id="prof-pic-remove-btn">Remove picture</button>` : ''}
        </div>
      </div>
      <div id="prof-pic-status" class="muted"></div>
    </div>

    <div class="card">
      <h3>Your details</h3>
      <label>Name</label><input type="text" id="prof-name" value="${escapeHtml(customer.name || '')}" />
      <label>Username <span class="muted-note">(shown instead of your email around the site — optional)</span></label>
      <input type="text" id="prof-username" value="${escapeHtml(customer.username || '')}" placeholder="e.g. randall" maxlength="40" />
      <label>Contact number</label><input type="text" id="prof-contact" value="${escapeHtml(customer.contact_number || '')}" />
      <label>Email</label><input type="email" id="prof-email" value="${escapeHtml(customer.email || '')}" />
      <label>Default address</label><input type="text" id="prof-address" value="${escapeHtml(customer.address || '')}" placeholder="Used to pre-fill delivery bookings" />
      <button class="primary" id="prof-save-btn" style="margin-top:12px;">Save changes</button>
      <div id="prof-save-status" class="muted" style="margin-top:8px;"></div>
    </div>

    <div class="card">
      <h3>Change password</h3>
      <label>Current password</label><input type="password" id="prof-cur-pass" autocomplete="current-password" />
      <label>New password</label><input type="password" id="prof-new-pass" autocomplete="new-password" placeholder="At least 8 characters" />
      <button class="primary" id="prof-pass-btn" style="margin-top:12px;">Update password</button>
      <div id="prof-pass-status" class="muted" style="margin-top:8px;"></div>
    </div>

    <div class="card">
      <h3>Session</h3>
      <p class="muted">Signed in as <strong>${escapeHtml(displayNameFor(state.user))}</strong> ${verifiedBadge(state.user)}
        ${state.user.username || state.user.name ? `(${escapeHtml(state.user.email)})` : ''}</p>
      <button class="secondary-btn" id="prof-logout-btn">Log out</button>
    </div>

    <div class="card danger-zone">
      <h3>Delete my account</h3>
      <p class="muted">This deactivates your profile and login right away. Your past booking and payment records are kept for financial/audit history, as required by law, but you won't be able to log back in with this account.</p>
      <button type="button" class="secondary-btn danger-btn" id="prof-delete-btn">Delete my account</button>
    </div>
  `;

  document.getElementById('prof-pic-upload-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('prof-pic-status');
    const fileInput = document.getElementById('prof-pic-input');
    const file = fileInput.files[0];
    if (!file) { statusEl.textContent = 'Choose a photo file first.'; return; }
    statusEl.textContent = 'Uploading…';
    try {
      const formData = new FormData();
      formData.append('image', file);
      // Bypass the shared api() helper — it always JSON-stringifies the
      // body, which can't carry a file (same approach as the admin's
      // item-photo uploader).
      const res = await fetch(`${API}/auth/me/profile-picture`, {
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
      localStorage.setItem('user', JSON.stringify(state.user));
      statusEl.textContent = 'Profile picture updated.';
      renderDashProfile(panel);
    } catch (err) {
      statusEl.textContent = err.message || 'Could not upload your picture — please try again.';
    }
  });

  document.getElementById('prof-pic-remove-btn')?.addEventListener('click', async () => {
    const statusEl = document.getElementById('prof-pic-status');
    try {
      await api('/auth/me/profile-picture', { method: 'DELETE' });
      state.user = { ...state.user, profile_picture_url: null };
      localStorage.setItem('user', JSON.stringify(state.user));
      renderDashProfile(panel);
    } catch (err) {
      statusEl.textContent = err.message || 'Could not remove your picture — please try again.';
    }
  });

  document.getElementById('prof-save-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('prof-save-status');
    statusEl.textContent = 'Saving…';
    try {
      await api(`/customers/${customerId}`, {
        method: 'PATCH',
        body: {
          name: document.getElementById('prof-name').value.trim(),
          username: document.getElementById('prof-username').value.trim(),
          contact_number: document.getElementById('prof-contact').value.trim(),
          email: document.getElementById('prof-email').value.trim(),
          address: document.getElementById('prof-address').value.trim(),
        },
      });
      // Name/username live on the `customers` row, but the nav/dashboard
      // header read from the cached state.user (from /auth/login or
      // /auth/me) — without this, a saved username wouldn't show up
      // anywhere until the next full login or tab refocus.
      await refreshCurrentUser();
      statusEl.textContent = 'Saved.';
    } catch (err) {
      statusEl.textContent = err.message || 'Could not save changes — please try again.';
    }
  });

  document.getElementById('prof-pass-btn').addEventListener('click', async () => {
    const statusEl = document.getElementById('prof-pass-status');
    const currentPassword = document.getElementById('prof-cur-pass').value;
    const newPassword = document.getElementById('prof-new-pass').value;
    if (!currentPassword || !newPassword) { statusEl.textContent = 'Fill in both fields.'; return; }
    statusEl.textContent = 'Updating…';
    try {
      await api('/auth/password', { method: 'PATCH', body: { currentPassword, newPassword } });
      statusEl.textContent = 'Password updated — please log in again.';
      setTimeout(() => { clearSession(); renderView('account'); }, 1200);
    } catch (err) {
      statusEl.textContent = err.message || 'Could not update your password.';
    }
  });

  document.getElementById('prof-logout-btn').addEventListener('click', async () => {
    try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
    clearSession();
    renderView('browse');
  });

  document.getElementById('prof-delete-btn').addEventListener('click', async () => {
    if (!confirm('Delete your account? You will be logged out immediately and this cannot be undone from here.')) return;
    try {
      await api(`/customers/${customerId}`, { method: 'DELETE' });
      clearSession();
      toast('Your account has been deleted.', 'ok');
      renderView('browse');
    } catch (err) {
      toast(err.message || 'Could not delete your account — please try again.', 'error');
    }
  });
}

async function renderAccount() {
  if (state.user && state.user.role === 'customer') {
    await renderCustomerDashboard();
    return;
  }
  app.innerHTML = `<h2>${!state.user && state.portalSession ? 'Dashboard' : 'Account'}</h2>`;
  renderAccountForm();
}

// ---------- Nav wiring ----------

const views = { browse: renderBrowse, book: renderBook, mybookings: renderMyBookings, account: renderAccount };
async function renderView(name) {
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  document.getElementById(`nav-${name}`).classList.add('active');
  await views[name]();
  // Fade the freshly-rendered view in so switching tabs feels smooth
  // instead of an instant content swap.
  app.classList.remove('view-fade');
  void app.offsetWidth; // force reflow so the animation replays every time
  app.classList.add('view-fade');
}
document.getElementById('nav-browse').addEventListener('click', () => renderView('browse'));
document.getElementById('nav-book').addEventListener('click', () => renderView('book'));
document.getElementById('nav-mybookings').addEventListener('click', () => renderView('mybookings'));
// Standalone page (own full-bleed canvas), not part of the renderView() SPA
// switcher above — so this just navigates there like nav-chat's widget toggle.
document.getElementById('nav-layout').addEventListener('click', () => { window.location.href = '/layout-designer.html'; });

const navAccountBtn = document.getElementById('nav-account');
// A signed-in Owner/Admin/Delivery visitor has nothing to log into here —
// swap the label to "Dashboard" and send them straight back rather than
// making them click through a login form for a session they already have.
// A signed-in customer also gets "Dashboard" now that it's a real one —
// see syncAccountNavLabel().
syncAccountNavLabel();
navAccountBtn.addEventListener('click', () => {
  if (!state.user && state.portalSession) {
    window.location.href = state.portalSession.path;
    return;
  }
  renderView('account');
});

// ---------- Chat widget (Section H "Chat/inquiry widget") ----------

const chatToggle = document.getElementById('chat-toggle');
const chatWidget = document.getElementById('chat-widget');
const chatMessages = document.getElementById('chat-messages');
const chatForm = document.getElementById('chat-form');
const chatInput = document.getElementById('chat-input');
const callAdminToggle = document.getElementById('call-admin-toggle');
const phoneChoiceBackdrop = document.getElementById('phone-choice-backdrop');
const phoneChoiceCall = document.getElementById('phone-choice-call');
const phoneChoiceText = document.getElementById('phone-choice-text');

function showAdminPhoneToggle() {
  callAdminToggle?.classList.remove('hidden');
}

function hideAdminPhoneToggle() {
  callAdminToggle?.classList.add('hidden');
}

function closePhoneChoice() {
  phoneChoiceBackdrop?.classList.add('hidden');
}

document.addEventListener('click', (event) => {
  const phoneLink = event.target.closest('.phone-action-link');
  if (phoneLink) {
    event.preventDefault();
    const phone = phoneLink.dataset.phone || ADMIN_PHONE_TEL;
    phoneChoiceCall.href = `tel:${phone}`;
    phoneChoiceText.href = `sms:${phone}`;
    phoneChoiceBackdrop.classList.remove('hidden');
    phoneChoiceCall.focus();
    return;
  }
  if (event.target === phoneChoiceBackdrop || event.target.closest('#phone-choice-close')) closePhoneChoice();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closePhoneChoice();
});

function openAssistedOrderChat() {
  if (!state.user || state.user.role !== 'customer') {
    toast('Please log in as a customer to chat with admin.', 'error');
    document.getElementById('nav-account')?.click();
    return;
  }
  showAdminPhoneToggle();
  if (chatWidget.classList.contains('hidden')) chatToggle.click();
  if (!chatInput.value.trim()) {
    chatInput.value = 'Hi admin, I need help placing my order.';
    chatInput.focus();
  }
}

chatToggle.addEventListener('click', async () => {
  chatWidget.classList.toggle('hidden');
  if (!chatWidget.classList.contains('hidden')) {
    showAdminPhoneToggle();
  } else {
    hideAdminPhoneToggle();
  }
  const customerId = getCustomerId();
  if (!chatWidget.classList.contains('hidden') && customerId) {
    const msgs = await api(`/chat/${customerId}`);
    chatMessages.innerHTML = msgs.map(renderChatMsg).join('');
    chatMessages.scrollTop = chatMessages.scrollHeight;
  }
});
document.getElementById('chat-close').addEventListener('click', () => chatWidget.classList.add('hidden'));

function renderChatMsg(m) {
  const isCustomer = m.sender_role === 'customer';
  // Prefer the live state.user picture for our own messages (freshest —
  // covers the moment right after uploading, before a fresh /chat fetch),
  // falling back to whatever the server attached to the message itself.
  const avatarUrl = isCustomer
    ? (state.user?.profile_picture_url || m.sender_profile_picture_url)
    : m.sender_profile_picture_url;
  const name = isCustomer ? displayNameFor(state.user) : 'Admin';
  return `<div class="chat-msg-row ${m.sender_role}">
    ${avatarHtml(avatarUrl, name, 'sm')}
    <div class="chat-msg">${escapeHtml(m.message)}</div>
  </div>`;
}
// Formats a number as a peso amount with thousands separators, e.g. 12500 -> "12,500".
function formatPeso(n) {
  const num = Number(n) || 0;
  return num.toLocaleString('en-PH', { maximumFractionDigits: 2 });
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s;
  return div.innerHTML;
}

// Renders a profile picture <img>, or a circular initials placeholder when
// the person hasn't uploaded one yet — used anywhere an avatar shows up
// (chat bubbles, chat header, account page). `size` is one of '' (default,
// 32px), 'sm' (22px, inline in chat), or 'lg' (76px, account page preview).
function avatarHtml(url, name, size = '') {
  const cls = `avatar${size ? ` avatar-${size}` : ''}`;
  if (url) return `<img class="${cls}" src="${escapeHtml(url)}" alt="${escapeHtml(name || 'Profile picture')}" />`;
  const initial = (name || '?').trim().charAt(0).toUpperCase() || '?';
  return `<div class="${cls}">${escapeHtml(initial)}</div>`;
}

// What to call a signed-in customer in the UI: their self-chosen username
// if they've set one, else their real name from signup, else fall back to
// the email so something always renders. See db/migrations/018_customer_username.sql.
function displayNameFor(user) {
  if (!user) return '';
  return user.username || user.name || user.email;
}

// Small inline "Verified" badge for a customer whose email is confirmed —
// shown next to their name wherever it appears (nav, dashboard header,
// profile settings) so verification status is visible at a glance instead
// of only surfacing as a warning banner when it's NOT verified.
function verifiedBadge(user) {
  if (!user || user.role !== 'customer' || !user.email_verified) return '';
  return '<span class="verified-badge" title="Email verified">✓ Verified</span>';
}

// Non-blocking toast notification — replaces the old alert()-based feedback
// across the customer site so a validation error or confirmation doesn't
// stop everything with a modal dialog the person has to dismiss to
// continue. Matches the pattern already used on the Admin/Owner/Delivery
// dashboards (see public/admin.js's toast()).
function toast(message, type = '') {
  const stack = document.getElementById('toast-stack');
  if (!stack) { console.warn(message); return; } // fallback if the container is ever missing
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const customerId = getCustomerId();
  if (!customerId) { toast('Please log in to chat with us.', 'error'); return; }
  const message = chatInput.value.trim();
  if (!message) return;
  chatInput.value = '';
  try {
    await api(`/chat/${customerId}`, { method: 'POST', body: { message } });
  } catch (err) { toast(err.message, 'error'); }
});

// ---------- Real-time (Section J) ----------

let socket = null;
function connectSocket() {
  if (!state.accessToken) return;
  if (socket) socket.disconnect();
  socket = io({ auth: { token: state.accessToken } });

  socket.on('chat_message', (msg) => {
    if (getCustomerId() && msg.customer_id === getCustomerId()) {
      chatMessages.insertAdjacentHTML('beforeend', renderChatMsg(msg));
      chatMessages.scrollTop = chatMessages.scrollHeight;
    }
  });

  socket.on('notification', (n) => {
    console.log('Notification:', n.message);
    // Live-refresh the dashboard if the customer already has it open, so a
    // reward/booking-status update shows up without a manual reload.
    const panel = document.getElementById('dash-panel');
    if (panel && (state.dashboardTab === 'notifications' || state.dashboardTab === 'overview')) {
      renderDashPanel();
    }
  });

  socket.on('availability_changed', () => {
    const grid = document.getElementById('item-grid');
    if (grid) renderItemGrid();
  });
}

// ---------- Init ----------

// Catches the case where someone is ALREADY logged in (session saved from
// before) and simply reloads/revisits this page — not just a brand-new
// login. Without this, an existing owner/admin/staff session just sits here
// showing "Signed in as..." instead of redirecting, since the login-form
// handler above only fires on an actual login button click.
if (state.user && state.user.role !== 'customer') {
  redirectToRolePortal({ accessToken: state.accessToken, refreshToken: state.refreshToken, user: state.user });
} else {
  if (state.accessToken) connectSocket();
  renderVerifyEmailBanner();
  renderView(layoutOrderParam === '1' ? 'book' : 'browse');

  // state.user is a snapshot taken at login time and cached in
  // localStorage — it never updates on its own. That made the "verify
  // your email" banner stick around forever, even right after clicking
  // the confirmation link, because the link opens in a separate tab and
  // has no way to touch this tab's in-memory state. Re-syncing against
  // GET /auth/me here (and again below, on tab refocus) picks up flags
  // like email_verified as soon as they actually change server-side.
  refreshCurrentUser();
  window.addEventListener('focus', refreshCurrentUser);
}

// ---------- Auto-logout after inactivity ----------
// Only meaningful once someone is actually logged in — this page also
// serves anonymous guests just browsing the catalog, and those shouldn't
// get bounced mid-browse just because they've been reading for a while.

async function logoutDueToInactivity() {
  try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
  clearSession();
  toast('You were logged out after a period of inactivity.', '');
  renderView('browse');
}

startIdleLogout({
  timeoutMs: 30 * 60 * 1000,
  warnBeforeMs: 60 * 1000,
  isActive: () => !!state.accessToken && state.user?.role === 'customer',
  onWarn: () => toast("You'll be logged out in a minute due to inactivity — tap anywhere to stay signed in.", ''),
  onTimeout: logoutDueToInactivity,
});

async function refreshCurrentUser() {
  if (!state.accessToken || !state.user || state.user.role !== 'customer') return;
  try {
    const fresh = await api('/auth/me');
    state.user = fresh;
    localStorage.setItem('user', JSON.stringify(fresh));
    renderVerifyEmailBanner();
  } catch (err) {
    // Non-fatal — banner just keeps showing whatever it last knew. A 401
    // here is already handled inside api() (session gets cleared).
    console.warn('Could not refresh current user:', err.message);
  }
}