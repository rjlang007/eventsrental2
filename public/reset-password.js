// Reset-password page: reads the single-use token from the URL query
// string (?token=...), lets the person set a new password, and posts it
// to POST /auth/reset-password. No auth headers here - this page is
// deliberately reachable while logged out (that's the whole point of a
// password reset link).

const form = document.getElementById('reset-form');
const noTokenMessage = document.getElementById('no-token-message');
const errorEl = document.getElementById('reset-error');
const successEl = document.getElementById('reset-success');
const submitBtn = document.getElementById('reset-submit');

const token = new URLSearchParams(window.location.search).get('token');

if (!token) {
  form.classList.add('hidden');
  noTokenMessage.classList.remove('hidden');
}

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

function showError(message) {
  errorEl.textContent = message;
  errorEl.classList.remove('hidden');
  successEl.classList.add('hidden');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  errorEl.classList.add('hidden');
  successEl.classList.add('hidden');

  const newPassword = document.getElementById('new-password').value;
  const confirmPassword = document.getElementById('confirm-password').value;

  if (newPassword.length < 8) {
    showError('Password must be at least 8 characters.');
    return;
  }
  if (newPassword !== confirmPassword) {
    showError("Passwords don't match.");
    return;
  }

  submitBtn.disabled = true;
  try {
    const res = await fetch('/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, newPassword }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      throw new Error(data.error || 'Password reset failed');
    }

    form.classList.add('hidden');
    successEl.textContent = 'Your password has been reset. You can now log in with your new password.';
    successEl.classList.remove('hidden');
  } catch (err) {
    submitBtn.disabled = false;
    showError(err.message);
  }
});
