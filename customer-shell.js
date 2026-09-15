// ============================================================
// Customer App — Dashboard Shell wiring
// Everything here is ADDITIVE on top of app.js: it never touches
// booking/browsing/payment logic, it just gives the existing
// views (browse/book/mybookings/account + the account dashboard's
// overview/availability/rewards/notifications/profile tabs) a
// proper sidebar + topbar shell, the same structural pattern the
// Admin Console uses, scoped to only what a customer should see.
// Loaded after app.js, so `state`, `api`, `app`, `renderView`,
// `renderAccount`, `clearSession` etc. are already in scope.
// ============================================================

const cshellEl = document.getElementById('cshell');
const pageTitleEl = document.getElementById('c-page-title');

function setActiveSidebar(id) {
  document.querySelectorAll('.c-side-link').forEach((b) => b.classList.remove('active'));
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
}

function closeMobileNav() {
  cshellEl.classList.remove('nav-open');
}

// ---------- Bottom tab bar (mobile) ----------
// Pure proxy onto the sidebar buttons it mirrors — no separate routing
// logic, so it can never drift out of sync with the drawer nav.

const BOTTOM_TAB_MAP = {
  'bt-browse': 'nav-browse',
  'bt-book': 'nav-book',
  'bt-mybookings': 'nav-mybookings',
  'bt-layout': 'nav-layout',
  'bt-account': 'nav-account',
};

function setActiveBottomTab(sidebarId) {
  const tabId = Object.keys(BOTTOM_TAB_MAP).find((k) => BOTTOM_TAB_MAP[k] === sidebarId);
  document.querySelectorAll('.c-bottom-tab').forEach((b) => b.classList.remove('active'));
  if (tabId) {
    const el = document.getElementById(tabId);
    if (el) el.classList.add('active');
  }
}

Object.entries(BOTTOM_TAB_MAP).forEach(([tabId, sidebarId]) => {
  const tabBtn = document.getElementById(tabId);
  if (!tabBtn) return;
  tabBtn.addEventListener('click', () => {
    const target = document.getElementById(sidebarId);
    if (target) target.click();
    setActiveBottomTab(sidebarId);
  });
});

// Any dashboard sub-section (Availability/Rewards/Notifications/Profile)
// falls under the "Account" tab visually, since they all live behind it.
['nav-account', 'nav-availability', 'nav-rewards', 'nav-notifications', 'nav-profile'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener('click', () => setActiveBottomTab('nav-account'));
});
document.getElementById('nav-browse').addEventListener('click', () => setActiveBottomTab('nav-browse'));
document.getElementById('nav-book').addEventListener('click', () => setActiveBottomTab('nav-book'));
document.getElementById('nav-mybookings').addEventListener('click', () => setActiveBottomTab('nav-mybookings'));
document.getElementById('nav-layout').addEventListener('click', () => setActiveBottomTab('nav-layout'));
setActiveBottomTab('nav-browse');

// ---------- Mobile drawer ----------

document.getElementById('c-menu-toggle').addEventListener('click', () => {
  cshellEl.classList.toggle('nav-open');
});
document.getElementById('c-sidebar-backdrop').addEventListener('click', closeMobileNav);
document.querySelectorAll('.c-side-link').forEach((btn) => btn.addEventListener('click', closeMobileNav));

// ---------- "Account" button: rebuild as icon + label so the ----------
// ---------- original syncAccountNavLabel() can't wipe the icon ----------

const acctBtn = document.getElementById('nav-account');
acctBtn.innerHTML = '<span class="c-side-icon">🏠</span> <span class="c-side-label">Account</span>';
let notifPollingDisabled = false;

async function refreshNotifBadge() {
  const badge = document.getElementById('c-count-notifications');
  if (!badge) return;
  if (notifPollingDisabled) return;
  if (!(state.user && state.user.role === 'customer')) {
    badge.classList.add('hidden');
    return;
  }
  try {
    const notifications = await api('/settings/notifications');
    const unread = notifications.filter((n) => !n.is_read).length;
    if (unread > 0) {
      badge.textContent = String(unread);
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  } catch {
    notifPollingDisabled = true;
    badge.classList.add('hidden');
  }
}

// Replaces app.js's syncAccountNavLabel with a version that (a) only
// touches the label span, not the whole button, and (b) also shows/hides
// the "My Account" dashboard group and sign-out button based on whether a
// customer is actually signed in. Every existing call site in app.js
// (setSession, clearSession, init, the nav click handler) calls this
// function by name, so overriding the global picks all of them up.
window.syncAccountNavLabel = function syncAccountNavLabel() {
  const hasDashboard = (state.user && state.user.role === 'customer') || (!state.user && state.portalSession);
  const label = acctBtn.querySelector('.c-side-label');
  if (label) label.textContent = hasDashboard ? 'Dashboard' : 'Account';

  const isCustomer = !!(state.user && state.user.role === 'customer');
  if (isCustomer && state.accessToken) notifPollingDisabled = false;
  ['c-dashboard-group-label', 'nav-availability', 'nav-rewards', 'nav-notifications', 'nav-profile', 'nav-logout']
    .forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.classList.toggle('hidden', !isCustomer);
    });
  const layoutBtn = document.getElementById('nav-layout');
  if (layoutBtn) layoutBtn.classList.remove('hidden');

  // Guest mode: no one is signed in at all (not even to another portal) —
  // show a bare landing page (marketing + login), no sidebar, no admin-
  // style topbar. The moment someone logs in, the full app shell appears.
  const isGuest = !state.user && !state.portalSession;
  cshellEl.classList.toggle('guest-mode', isGuest);
  // Mirrored onto <body> (not just #cshell) so style.css's page-level fixed
  // elements — chat bubble, call button, toast stack, all outside #cshell —
  // can offset themselves above the mobile bottom tab bar without needing
  // a CSS variable to cross a sibling boundary.
  document.body.classList.toggle('has-bottom-nav', !isGuest);
  const guestHeader = document.getElementById('guest-header');
  if (guestHeader) guestHeader.classList.toggle('hidden', !isGuest);

  const whoami = document.getElementById('c-whoami');
  if (whoami) {
    whoami.innerHTML = '';
    if (isCustomer) {
      const l1 = document.createElement('div');
      l1.textContent = 'Signed in as';
      const l2 = document.createElement('strong');
      l2.textContent = state.user.email || '';
      whoami.appendChild(l1);
      whoami.appendChild(l2);
    } else {
      whoami.textContent = 'Browsing as guest';
    }
  }

  refreshNotifBadge();
};

// Apply once immediately — app.js already called the OLD version of this
// function during its own init (before this script ran), so the label/
// sidebar-groups need a first pass with the patched logic too.
window.syncAccountNavLabel();
setInterval(refreshNotifBadge, 60000);

// ---------- Topbar title sync for the views app.js already renders ----------

['nav-browse', 'nav-book', 'nav-mybookings', 'nav-layout'].forEach((id) => {
  const btn = document.getElementById(id);
  btn.addEventListener('click', () => { pageTitleEl.textContent = btn.dataset.title || btn.textContent.trim(); });
});
acctBtn.addEventListener('click', () => {
  const label = acctBtn.querySelector('.c-side-label');
  pageTitleEl.textContent = label ? label.textContent : 'Dashboard';
});

// ---------- Customer-only dashboard sub-sections ----------
// (Availability & Calendar / Rewards / Notifications / Profile & Settings)
// These reuse the exact same tabbed dashboard app.js already builds for
// the "Account" view (renderAccount -> renderCustomerDashboard), just
// promoted to their own top-level sidebar links with a preselected tab.

async function goDashboardTab(tab, btnId, title) {
  const isCustomer = !!(state.user && state.user.role === 'customer');
  closeMobileNav();
  if (!isCustomer) {
    // Not signed in — same guarded fallback the rest of the app uses
    // (shows the login/register form) rather than a broken dashboard.
    setActiveSidebar('nav-account');
    const label = acctBtn.querySelector('.c-side-label');
    pageTitleEl.textContent = label ? label.textContent : 'Account';
    await renderView('account');
    return;
  }
  state.dashboardTab = tab;
  setActiveSidebar(btnId);
  pageTitleEl.textContent = title;
  await renderAccount();
  app.classList.remove('view-fade');
  void app.offsetWidth; // force reflow so the fade-in animation replays
  app.classList.add('view-fade');
}

document.getElementById('nav-availability').addEventListener('click', () => goDashboardTab('availability', 'nav-availability', 'Availability & Calendar'));
document.getElementById('nav-rewards').addEventListener('click', () => goDashboardTab('rewards', 'nav-rewards', 'Rewards'));
document.getElementById('nav-notifications').addEventListener('click', () => goDashboardTab('notifications', 'nav-notifications', 'Notifications'));
document.getElementById('nav-profile').addEventListener('click', () => goDashboardTab('profile', 'nav-profile', 'Profile & Settings'));

// ---------- Chat: just opens the existing floating widget ----------

document.getElementById('nav-chat').addEventListener('click', () => {
  document.getElementById('chat-toggle').click();
});

// ---------- Guest landing header: "Log in / Create account" ----------
// Jumps straight to the Account tab's login/register form (renderAccountForm),
// same as clicking the sidebar's Account link would if it were visible.
document.getElementById('guest-login-btn').addEventListener('click', async () => {
  setActiveSidebar('nav-account');
  pageTitleEl.textContent = 'Account';
  await renderView('account');
  document.getElementById('app').scrollIntoView({ behavior: 'smooth', block: 'start' });
});


// ---------- Log out ----------

document.getElementById('nav-logout').addEventListener('click', async () => {
  try {
    await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } });
  } catch { /* best-effort — clear the local session either way */ }
  clearSession();
  setActiveSidebar('nav-browse');
  setActiveBottomTab('nav-browse');
  pageTitleEl.textContent = 'Browse Catalog';
  renderView('browse');
});
