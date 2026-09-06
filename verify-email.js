// Verify-email page: reads the single-use token from the URL query string
// (?token=...) and immediately posts it to POST /auth/verify-email — no
// button to click, the link itself is the confirmation action. No auth
// headers here; this page is deliberately reachable while logged out.

const loadingEl = document.getElementById('verify-loading');
const successEl = document.getElementById('verify-success');
const errorEl = document.getElementById('verify-error');
const errorTextEl = document.getElementById('verify-error-text');

function showError(message) {
  loadingEl.classList.add('hidden');
  errorTextEl.textContent = message;
  errorEl.classList.remove('hidden');
}

function showSuccess() {
  loadingEl.classList.add('hidden');
  successEl.classList.remove('hidden');
}

const token = new URLSearchParams(window.location.search).get('token');

if (!token) {
  showError('This confirmation link is missing its token. Please use the link from your email, or request a new one from the login page.');
} else {
  fetch('/auth/verify-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  })
    .then(async (res) => {
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Email verification failed');
      showSuccess();
    })
    .catch((err) => showError(err.message));
}
