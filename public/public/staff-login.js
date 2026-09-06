// ============================================================
// Shared login page for Owner (Mother/Wife) and Delivery Crew accounts.
// This page has no dashboard of its own — it only authenticates, then
// sends the browser on to /owner or /delivery depending on the account's
// actual role, using the same routeForRole/redirectToRolePortal pattern
// as app.js/admin.js/owner.js/delivery.js. Admin and Customer accounts
// are rejected here with a message pointing them to their own pages.
// ============================================================

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  return res.json();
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

document.getElementById('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  const errBox = document.getElementById('login-error');
  errBox.textContent = '';
  try {
    const data = await api('/auth/login', { method: 'POST', body: { email, password } });
    if (data.user.role !== 'owner' && data.user.role !== 'delivery_staff') {
      errBox.textContent = 'This login is for Owner and Delivery Crew accounts only. Admin and Customer have their own pages.';
      return;
    }
    redirectToRolePortal(data);
  } catch (err) {
    errBox.textContent = err.message;
  }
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
const loginForm = document.getElementById('login-form');
const forgotForm = document.getElementById('forgot-form');
const forgotError = document.getElementById('forgot-error');
const forgotSuccess = document.getElementById('forgot-success');

document.getElementById('show-forgot').addEventListener('click', () => {
  loginForm.classList.add('hidden');
  forgotForm.classList.remove('hidden');
  forgotError.textContent = '';
  forgotSuccess.classList.add('hidden');
});
document.getElementById('show-login').addEventListener('click', () => {
  forgotForm.classList.add('hidden');
  loginForm.classList.remove('hidden');
});

forgotForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const email = document.getElementById('forgot-email').value;
  forgotError.textContent = '';
  forgotSuccess.classList.add('hidden');
  try {
    const data = await api('/auth/forgot-password', { method: 'POST', body: { email } });
    forgotSuccess.textContent = data.message;
    forgotSuccess.classList.remove('hidden');
    forgotForm.querySelector('button[type="submit"]').disabled = true;
  } catch (err) {
    forgotError.textContent = err.message;
  }
});

// ---------- Init ----------
// If this browser already has a valid Owner or Delivery session, skip the
// form entirely and go straight to the right dashboard.
(function checkExistingSession() {
  const ownerToken = localStorage.getItem('owner_accessToken');
  const ownerUser = JSON.parse(localStorage.getItem('owner_user') || 'null');
  if (ownerToken && ownerUser?.role === 'owner') {
    window.location.href = '/owner';
    return;
  }
  const deliveryToken = localStorage.getItem('delivery_accessToken');
  const deliveryUser = JSON.parse(localStorage.getItem('delivery_user') || 'null');
  if (deliveryToken && deliveryUser?.role === 'delivery_staff') {
    window.location.href = '/delivery';
  }
})();
