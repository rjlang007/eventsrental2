// Auto-logout after a period of inactivity.
//
// This is separate from (and on top of) the token expiry in utils/auth.js -
// a 15-minute access token that silently refreshes itself on every API call,
// and a 30-day refresh token. Neither of those cares whether a person is
// actually *at* the device: someone who logs into the admin panel on a
// shared computer and walks away stays signed in indefinitely as long as
// the tab is open, because nothing ever calls the API to trigger a refresh.
// This file watches for real user activity (mouse, keyboard, touch, scroll)
// and forces a logout once none has happened for `timeoutMs`.
//
// Shared across all 4 portals (admin.js, owner.js, delivery.js, app.js) -
// each portal keeps its own separate localStorage-based session (see the
// admin_/owner_/delivery_/plain accessToken keys in those files), so this
// helper doesn't know or care which portal it's running in. Each portal
// just calls startIdleLogout() once, at the bottom of its own script, with
// callbacks that plug into that portal's existing session/login functions.
//
// Timestamp-diff based (not a single setTimeout) so it stays correct across
// laptop sleep/background-tab throttling: a periodic check compares "now"
// against the last recorded activity time, so a tab that was asleep for two
// hours logs out immediately on wake instead of waiting for a fresh timer.
function startIdleLogout({
  timeoutMs = 30 * 60 * 1000,   // how long with no activity before logging out
  warnBeforeMs = 60 * 1000,     // show a warning this long before the cutoff (0 to disable)
  checkIntervalMs = 15 * 1000,  // how often to check elapsed idle time
  isActive,                     // () => boolean - is there a session worth timing out?
  onWarn,                       // () => void - called once, warnBeforeMs before logout
  onTimeout,                    // () => void - called once idle time is exceeded
}) {
  let lastActivityAt = Date.now();
  let warned = false;

  function recordActivity() {
    lastActivityAt = Date.now();
    warned = false;
  }

  // passive: true - these fire on essentially every mouse move / scroll
  // tick, so they must never block the browser's own handling of the event.
  ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach((evt) => {
    window.addEventListener(evt, recordActivity, { passive: true });
  });

  function check() {
    if (!isActive()) return;
    const idleFor = Date.now() - lastActivityAt;
    if (idleFor >= timeoutMs) {
      recordActivity(); // reset so onTimeout can't fire twice in a row
      onTimeout();
    } else if (!warned && warnBeforeMs > 0 && idleFor >= timeoutMs - warnBeforeMs) {
      warned = true;
      onWarn && onWarn();
    }
  }

  // Also re-check the instant a backgrounded/minimized tab becomes visible
  // again, rather than waiting for the next interval tick or mouse move.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });

  setInterval(check, checkIntervalMs);
}
