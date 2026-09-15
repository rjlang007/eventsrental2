// ============================================================
// Delivery Staff Portal — Master Prompt Section M "Delivery Staff" sitemap:
//   1. Today's Jobs — list, sorted by time
//   2. Job Detail — address + map, items to bring, customer contact,
//      pay for this job, status buttons, ID-held/returned checkboxes
//   3. My Schedule — upcoming assigned jobs
//   4. My Payouts — completed jobs and amounts paid/pending
//   5. Profile — contact info, password
// Mobile-first, vanilla JS, own localStorage keys (delivery_*) so a
// staff session never collides with an admin/owner/customer session
// open in another tab.
// ============================================================

const state = {
  accessToken: localStorage.getItem('delivery_accessToken') || null,
  refreshToken: localStorage.getItem('delivery_refreshToken') || null,
  user: JSON.parse(localStorage.getItem('delivery_user') || 'null'),
  view: 'today',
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
    localStorage.setItem('delivery_accessToken', data.accessToken);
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
  localStorage.setItem('delivery_accessToken', data.accessToken);
  localStorage.setItem('delivery_refreshToken', data.refreshToken);
  localStorage.setItem('delivery_user', JSON.stringify(data.user));
}
function clearSession() {
  state.accessToken = state.refreshToken = state.user = null;
  localStorage.removeItem('delivery_accessToken');
  localStorage.removeItem('delivery_refreshToken');
  localStorage.removeItem('delivery_user');
}

// ---------- Small helpers ----------

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s == null ? '' : String(s);
  return d.innerHTML;
}
function money(n) {
  if (n == null) return '—';
  return `₱${Number(n).toLocaleString('en-PH', { maximumFractionDigits: 2 })}`;
}
function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-PH', { weekday: 'short', month: 'short', day: 'numeric' });
}
function fmtTime(t) {
  if (!t) return '';
  const [h, m] = t.split(':');
  const hour = Number(h);
  const ampm = hour >= 12 ? 'PM' : 'AM';
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${m} ${ampm}`;
}
function todayISO() {
  return new Date().toISOString().slice(0, 10);
}
function badge(text, cls) {
  return `<span class="badge ${cls}">${esc(text)}</span>`;
}
const JOB_STATUS_ICONS = {
  assigned: '📋',
  en_route: '🚚',
  picked_up: '📦',
  delivered: '✅',
  completed: '🎉',
};
function jobBadge(status) {
  const icon = JOB_STATUS_ICONS[status] || '•';
  return badge(`${icon} ${status.replace('_', ' ')}`, `job-${status}`);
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
// handler is in flight, so a double-tap on spotty field signal can't fire
// the same update request twice.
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
function myStaffId() {
  return state.user.linked_staff_id;
}

// Sort by planned route stop order first (set by the admin's Delivery
// Routes optimizer — see routes/staff.js POST /staff/route/save), falling
// back to start_time for anyone whose route hasn't been planned yet, so
// nothing silently reorders/disappears just because a route wasn't set.
function sortByRoute(jobs) {
  return jobs.slice().sort((a, b) => {
    const seqA = a.route_sequence ?? Infinity;
    const seqB = b.route_sequence ?? Infinity;
    if (seqA !== seqB) return seqA - seqB;
    return (a.start_time || '').localeCompare(b.start_time || '');
  });
}
function stopBadge(routeSequence) {
  return routeSequence != null ? `<div class="jc-stop">Stop ${routeSequence}</div>` : '';
}

async function getSchedule(force) {
  if (!getSchedule._cache || force) getSchedule._cache = await api(`/staff/${myStaffId()}/schedule`);
  return getSchedule._cache;
}

// ============================================================
// TODAY'S JOBS
// ============================================================

async function viewToday(root) {
  root.innerHTML = `<div class="empty">Loading today's jobs…</div>`;
  const schedule = await getSchedule(true);
  const today = todayISO();
  const jobs = sortByRoute(
    schedule.filter((j) => j.event_date?.slice(0, 10) === today && j.job_status !== 'completed')
  );

  root.innerHTML = `
    <h1>Today's Jobs</h1>
    <p class="muted" style="margin-bottom:14px;">${fmtDate(today)}</p>
    ${
      jobs.length
        ? jobs
            .map(
              (j) => `<div class="job-card" data-booking="${j.booking_id}">
          <div class="jc-time">${fmtTime(j.start_time) || '—'}</div>
          <div class="jc-main">
            <div class="jc-title">${esc(j.job_type)} — ${esc(j.customer_name)}</div>
            <div class="jc-sub">${esc(j.delivery_address || 'No address on file')}</div>
            ${stopBadge(j.route_sequence)}
          </div>
          ${jobBadge(j.job_status)}
          <div class="jc-arrow">&#8250;</div>
        </div>`
            )
            .join('')
        : `<div class="empty">No jobs left for today. Check "Schedule" for what's coming up.</div>`
    }
  `;

  root.querySelectorAll('.job-card').forEach((card) =>
    card.addEventListener('click', () => navigate('jobDetail', { bookingId: card.dataset.booking }))
  );
}

// ============================================================
// STOPS — where + who to deliver to, all upcoming stops at a glance.
// Plain address list, no map and no GPS/live location of any kind — each
// stop shows the delivery address as typed by the customer, plus a
// "Directions" link that opens Google Maps with that address as the
// destination search (Google does its own geocoding there; we don't plot
// anything ourselves).
// ============================================================

async function viewMap(root) {
  root.innerHTML = `<div class="empty">Loading stops…</div>`;
  const schedule = await getSchedule(true);
  const today = todayISO();

  // Only delivery-fulfillment jobs have a physical stop — pickup jobs mean
  // the customer comes to the shop, so there's nothing to list here.
  // Only upcoming, not-yet-completed jobs, so this doesn't clutter with
  // finished stops.
  const deliveryJobs = sortByRoute(
    schedule.filter(
      (j) => j.fulfillment_method === 'delivery' && j.job_status !== 'completed' && j.event_date?.slice(0, 10) >= today
    )
  );

  root.innerHTML = `
    <h1>Delivery Stops</h1>
    <p class="muted" style="margin-bottom:14px;">Where and who to deliver to — upcoming stops only.</p>
    ${
      !deliveryJobs.length
        ? `<div class="empty">No upcoming delivery stops. (Pickup jobs don't appear here; check "Today" or "Schedule" for those.)</div>`
        : deliveryJobs
            .map((j) => {
              const directionsUrl = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(j.delivery_address || '')}`;
              return `<div class="job-card" data-booking="${j.booking_id}">
                <div class="jc-time">${fmtDate(j.event_date)}${j.start_time ? ' · ' + esc(fmtTime(j.start_time)) : ''}</div>
                <div class="jc-main">
                  <div class="jc-title">${esc(j.job_type)} — ${esc(j.customer_name)}</div>
                  <div class="jc-sub">${esc(j.delivery_address || 'No address on file')}</div>
                  ${stopBadge(j.route_sequence)}
                  ${j.delivery_address ? `<a href="${directionsUrl}" target="_blank" rel="noopener" class="map-directions-link" onclick="event.stopPropagation()">Directions</a>` : ''}
                </div>
                ${jobBadge(j.job_status)}
                <div class="jc-arrow">&#8250;</div>
              </div>`;
            })
            .join('')
    }
  `;

  root.querySelectorAll('.job-card').forEach((card) =>
    card.addEventListener('click', () => navigate('jobDetail', { bookingId: card.dataset.booking }))
  );
}

// ============================================================
// JOB DETAIL
// ============================================================

async function viewJobDetail(root, params) {
  root.innerHTML = `<div class="empty">Loading job…</div>`;
  const staffId = myStaffId();
  const bookingId = params.bookingId;

  const [schedule, booking] = await Promise.all([getSchedule(), api(`/bookings/${bookingId}`)]);
  const job = schedule.find((j) => String(j.booking_id) === String(bookingId));
  if (!job) {
    root.innerHTML = `<div class="empty">Job not found in your schedule.</div>`;
    return;
  }

  const mapQuery = encodeURIComponent(booking.delivery_address || '');
  const itemsList = (booking.items || [])
    .map((it) => `<div class="kv"><div class="k">${esc(it.item_type_name)}</div><div class="v">${it.quantity} × ${it.days_rented} day(s)</div></div>`)
    .join('');

  // Next status in the assigned -> en_route -> delivered/picked_up -> completed chain.
  // Delivery/setup jobs land on "delivered"; pickup/teardown jobs land on "picked_up".
  const arrivalStatus = ['pickup', 'teardown'].includes(job.job_type) ? 'picked_up' : 'delivered';
  const nextStatusMap = { assigned: 'en_route', en_route: arrivalStatus, delivered: 'completed', picked_up: 'completed' };
  const nextLabelMap = {
    en_route: 'Start: mark en route',
    [arrivalStatus === 'delivered' ? 'delivered' : '__unused']: 'Mark delivered / setup complete',
    picked_up: 'Mark picked up / returned',
    completed: 'Mark job completed',
  };
  const nextStatus = nextStatusMap[job.job_status];

  root.innerHTML = `
    <button class="back-link" id="back-btn">&#8249; Back</button>
    <h1>${esc(job.job_type)} — Booking #${booking.id}</h1>
    <p class="muted" style="margin-bottom:12px;">${fmtDate(booking.event_date)} · ${fmtTime(job.start_time)}${job.end_time ? '–' + fmtTime(job.end_time) : ''}</p>

    <div class="panel">
      <div class="kv"><div class="k">Status</div><div class="v">${jobBadge(job.job_status)}</div></div>
      <div class="kv"><div class="k">Your pay</div><div class="v money good">${money(job.pay_amount)}</div></div>
      <div class="kv"><div class="k">Customer</div><div class="v">${esc(booking.customer_name)}</div></div>
      <div class="kv"><div class="k">Contact</div><div class="v">${esc(booking.contact_number || '—')}</div></div>
    </div>

    <div class="panel">
      <h3>Address</h3>
      <p class="hint">${esc(booking.delivery_address || 'No address on file')}</p>
      ${
        booking.delivery_address
          ? `<a href="https://www.google.com/maps/dir/?api=1&destination=${mapQuery}" target="_blank" rel="noopener"><button class="btn block">Open directions</button></a>`
          : ''
      }
    </div>

    <div class="panel">
      <h3>Items to bring</h3>
      ${itemsList || '<div class="empty">No items listed.</div>'}
    </div>

    <div class="panel">
      <h3>Floor plan</h3>
      <div id="job-layout-panel"><div class="empty">Loading…</div></div>
    </div>

    <div class="panel">
      <h3>Count items (QR scan)</h3>
      <p class="hint">Scan each unit's printed QR tag — a barcode scanner or phone QR app types the code + Enter automatically, no photo needed.</p>
      <label>Direction</label>
      <select id="scan-direction">
        <option value="out" ${['delivery', 'setup'].includes(job.job_type) ? 'selected' : ''}>Loading out (leaving warehouse)</option>
        <option value="in" ${['pickup', 'teardown'].includes(job.job_type) ? 'selected' : ''}>Returning in (back at warehouse)</option>
      </select>
      <input type="text" id="scan-input" placeholder="Scan or type unit code, then Enter" style="margin-top:8px;" autocomplete="off" />
      <div id="scan-summary" style="margin-top:12px;"><div class="empty">Loading counts…</div></div>
    </div>

    <div class="panel">
      <h3>Job status</h3>
      <p class="hint">Update as you go — the admin sees this live.</p>
      <label>Proof photo (optional)</label>
      <input type="file" id="proof-photo" accept="image/*" capture="environment" />
      <div class="btn-grid single" style="margin-top:12px;">
        ${
          nextStatus
            ? `<button class="btn primary block" id="advance-btn" data-next="${nextStatus}">${
                nextStatus === 'en_route'
                  ? nextLabelMap.en_route
                  : nextStatus === 'completed'
                  ? nextLabelMap.completed
                  : nextStatus === 'picked_up'
                  ? nextLabelMap.picked_up
                  : 'Mark delivered / setup complete'
              }</button>`
            : `<div class="empty">This job is complete.</div>`
        }
      </div>
    </div>

    <div class="panel">
      <h3>ID collateral</h3>
      <p class="hint">Physical ID only — never a photo of the ID itself.</p>
      <div class="kv"><div class="k">Currently held</div><div class="v">${booking.id_held ? badge(booking.id_held, 'held-yes') : badge('none yet', 'held-no')}</div></div>
      <div class="kv"><div class="k">Returned</div><div class="v">${badge(booking.id_returned ? 'yes' : 'not yet', booking.id_returned ? 'held-yes' : 'held-no')}</div></div>
      <label>Type of ID held (e.g. Driver's License)</label>
      <input type="text" id="id-type" placeholder="e.g. Driver's License" />
      <div class="btn-grid" style="margin-top:10px;">
        <button class="btn" id="hold-id-btn">Mark ID held</button>
        <button class="btn good" id="return-id-btn" ${booking.id_returned ? 'disabled' : ''}>Mark ID returned</button>
      </div>
    </div>
  `;

  document.getElementById('back-btn').addEventListener('click', () => navigate('today'));

  async function renderScanSummary() {
    const el = document.getElementById('scan-summary');
    try {
      const rows = await api(`/staff/jobs/${bookingId}/scan-summary`);
      el.innerHTML = rows.length
        ? rows
            .map(
              (r) => `<div class="kv">
                <div class="k">${esc(r.item_type_name)}</div>
                <div class="v">${r.scanned_out_count}/${r.expected_quantity} out · ${r.scanned_in_count}/${r.expected_quantity} in
                  ${r.short_on_return ? '<span class="badge held-no">short on return</span>' : ''}
                </div>
              </div>`
            )
            .join('')
        : '<div class="empty">No items to scan.</div>';
    } catch (err) {
      el.innerHTML = `<div class="empty">Could not load counts.</div>`;
    }
  }
  renderScanSummary();

  (async () => {
    const panel = document.getElementById('job-layout-panel');
    try {
      const layouts = await api(`/layouts/booking/${bookingId}`);
      panel.innerHTML = layouts.length
        ? layouts.map((l) => `
            <div class="kv">
              <div class="k">${esc(l.name)}</div>
              <div class="v"><a href="/layout-designer.html?id=${l.id}" target="_blank" rel="noopener"><button class="btn block">Open floor plan ↗</button></a></div>
            </div>`).join('')
        : '<div class="empty">Customer hasn\'t sketched a floor plan for this event.</div>';
    } catch {
      panel.innerHTML = '<div class="empty">Could not load floor plan.</div>';
    }
  })();

  const scanInput = document.getElementById('scan-input');
  scanInput.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const unit_code = scanInput.value.trim();
    scanInput.value = '';
    if (!unit_code) return;
    const direction = document.getElementById('scan-direction').value;
    try {
      const result = await api(`/staff/jobs/${bookingId}/scan`, { method: 'PATCH', body: { direction, unit_code } });
      toast(result.already_scanned ? `${unit_code} already scanned` : `${unit_code} recorded`, result.already_scanned ? 'ok' : 'ok');
      renderScanSummary();
    } catch (err) {
      toast(err.message, 'err');
    }
    scanInput.focus();
  });

  const advanceBtn = document.getElementById('advance-btn');
  if (advanceBtn) {
    advanceBtn.addEventListener('click', async () => {
      advanceBtn.disabled = true;
      try {
        let proof_photo_url;
        const file = document.getElementById('proof-photo').files[0];
        if (file) {
          const fd = new FormData();
          fd.append('file', file);
          const uploaded = await api('/payments/condition-photo', { method: 'POST', body: fd });
          proof_photo_url = uploaded.file_ref;
        }
        const next = advanceBtn.dataset.next;
        await api(`/staff/jobs/${bookingId}/${staffId}/status`, { method: 'PATCH', body: { job_status: next, proof_photo_url } });
        if (next === 'completed') {
          // Section 5D: completing a job doesn't complete the booking itself —
          // that's a separate admin/staff action on the booking as a whole —
          // but if every assigned job on this booking is done, nudge status forward.
          toast('Job marked complete.', 'ok');
        } else {
          toast('Status updated.', 'ok');
        }
        getSchedule._cache = null;
        navigate('jobDetail', { bookingId });
      } catch (err) {
        toast(err.message, 'err');
        advanceBtn.disabled = false;
      }
    });
  }

  document.getElementById('hold-id-btn').addEventListener('click', async () => {
    const idType = document.getElementById('id-type').value.trim();
    if (!idType) return toast('Enter what type of ID you\'re holding first.', 'err');
    try {
      await api(`/bookings/${bookingId}/id-collateral`, { method: 'PATCH', body: { id_held: idType } });
      toast('ID marked as held.', 'ok');
      navigate('jobDetail', { bookingId });
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  document.getElementById('return-id-btn').addEventListener('click', async () => {
    try {
      await api(`/bookings/${bookingId}/id-collateral`, { method: 'PATCH', body: { id_returned: true } });
      toast('ID marked as returned.', 'ok');
      navigate('jobDetail', { bookingId });
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

// ============================================================
// MY SCHEDULE
// ============================================================

async function viewSchedule(root) {
  root.innerHTML = `<div class="empty">Loading your schedule…</div>`;
  const schedule = await getSchedule(true);
  const today = todayISO();
  const upcoming = schedule
    .filter((j) => j.event_date?.slice(0, 10) >= today)
    .sort((a, b) => {
      const dateCmp = a.event_date.localeCompare(b.event_date);
      if (dateCmp !== 0) return dateCmp;
      const seqA = a.route_sequence ?? Infinity;
      const seqB = b.route_sequence ?? Infinity;
      if (seqA !== seqB) return seqA - seqB;
      return (a.start_time || '').localeCompare(b.start_time || '');
    });

  const byDate = {};
  for (const j of upcoming) {
    const key = j.event_date.slice(0, 10);
    byDate[key] = byDate[key] || [];
    byDate[key].push(j);
  }

  root.innerHTML = `
    <h1>My Schedule</h1>
    <p class="muted" style="margin-bottom:14px;">Upcoming assigned jobs</p>
    ${
      Object.keys(byDate).length
        ? Object.entries(byDate)
            .map(
              ([date, jobs]) => `
          <div class="section-label">${fmtDate(date)}</div>
          ${jobs
            .map(
              (j) => `<div class="job-card" data-booking="${j.booking_id}">
              <div class="jc-time">${fmtTime(j.start_time) || '—'}</div>
              <div class="jc-main">
                <div class="jc-title">${esc(j.job_type)} — ${esc(j.customer_name)}</div>
                <div class="jc-sub">${esc(j.delivery_address || 'No address on file')}</div>
                ${stopBadge(j.route_sequence)}
              </div>
              ${jobBadge(j.job_status)}
              <div class="jc-arrow">&#8250;</div>
            </div>`
            )
            .join('')}
        `
            )
            .join('')
        : `<div class="empty">Nothing on the calendar yet.</div>`
    }
  `;

  root.querySelectorAll('.job-card').forEach((card) =>
    card.addEventListener('click', () => navigate('jobDetail', { bookingId: card.dataset.booking }))
  );
}

// ============================================================
// MY PAYOUTS
// ============================================================

async function viewPayouts(root) {
  root.innerHTML = `<div class="empty">Loading payouts…</div>`;
  const rows = await api(`/staff/${myStaffId()}/payouts`);

  // Note: booking_staff has no dedicated payout_status column (unlike owner
  // earnings, which does) — "paid" here is inferred from job_status ===
  // 'completed' as the closest available signal. Flag to admin if a real
  // payout_status field is wanted later.
  const earned = rows.filter((r) => r.job_status === 'completed').reduce((s, r) => s + Number(r.pay_amount || 0), 0);
  const pending = rows.filter((r) => r.job_status !== 'completed').reduce((s, r) => s + Number(r.pay_amount || 0), 0);

  root.innerHTML = `
    <h1>My Payouts</h1>
    <div class="stat-row" style="margin-top:12px;">
      <div class="stat-card"><div class="label">Earned (completed jobs)</div><div class="value good">${money(earned)}</div></div>
      <div class="stat-card"><div class="label">Pending (in progress)</div><div class="value pending">${money(pending)}</div></div>
    </div>
    <div class="panel">
      <h3>Job history</h3>
      ${
        rows.length
          ? rows
              .map(
                (r) => `<div class="job-card" style="cursor:default;">
            <div class="jc-time">${fmtDate(r.event_date)}</div>
            <div class="jc-main">
              <div class="jc-title">Booking #${r.booking_id} — ${esc(r.job_type)}</div>
              <div class="jc-sub">${jobBadge(r.job_status)}</div>
            </div>
            <div class="money good">${money(r.pay_amount)}</div>
          </div>`
              )
              .join('')
          : `<div class="empty">No jobs yet.</div>`
      }
    </div>
  `;
}

// ============================================================
// PROFILE
// ============================================================

async function viewProfile(root) {
  root.innerHTML = `<div class="empty">Loading profile…</div>`;
  const staffId = myStaffId();
  const staff = await api(`/staff/${staffId}`);

  root.innerHTML = `
    <h1>Profile</h1>
    <div class="panel">
      <p class="hint">Your pay rate is set by the admin. You can update your own name and contact number below.</p>
      <div class="kv"><div class="k">Pay rate/job</div><div class="v money good">${money(staff.rate_per_job)}</div></div>
      <hr class="divider" />
      <form id="profile-form">
        <label>Name</label>
        <input type="text" id="p-name" value="${esc(staff.name || '')}" />
        <label>Contact number</label>
        <input type="text" id="p-contact" value="${esc(staff.contact_number || '')}" />
        <button type="submit" class="btn primary block" style="margin-top:12px;">Save</button>
      </form>
    </div>

    <div class="panel">
      <h3>Change password</h3>
      <form id="password-form">
        <label>Current password</label>
        <input type="password" id="p-current" required />
        <label>New password (min. 8 characters)</label>
        <input type="password" id="p-new" minlength="8" required />
        <button type="submit" class="btn primary block" style="margin-top:12px;">Update password</button>
      </form>
    </div>
  `;

  guardedSubmit('profile-form', async (e) => {
    e.preventDefault();
    try {
      await api(`/staff/${staffId}`, {
        method: 'PATCH',
        body: { name: document.getElementById('p-name').value, contact_number: document.getElementById('p-contact').value },
      });
      toast('Profile updated.', 'ok');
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
      toast('Password updated.', 'ok');
      e.target.reset();
    } catch (err) {
      toast(err.message, 'err');
    }
  }, 'Updating…');
}

// ============================================================
// Navigation
// ============================================================

const VIEWS = { today: viewToday, map: viewMap, jobDetail: viewJobDetail, schedule: viewSchedule, payouts: viewPayouts, profile: viewProfile };

let lastParams = {};
function navigate(view, params = {}) {
  state.view = view;
  lastParams = params;
  const tabView = view === 'jobDetail' ? 'today' : view;
  document.querySelectorAll('.tab-link').forEach((b) => b.classList.toggle('active', b.dataset.view === tabView));
  const content = document.getElementById('content');
  content.innerHTML = `<div class="empty">Loading…</div>`;
  VIEWS[view](content, params).catch((err) => {
    content.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  });
}

document.querySelectorAll('.tab-link').forEach((btn) => btn.addEventListener('click', () => navigate(btn.dataset.view)));

// ============================================================
// Auth wiring
// ============================================================

const appShell = document.getElementById('app-shell');

function showApp() {
  appShell.classList.remove('hidden');
  navigate('today');
}
// This page no longer has its own login form — Delivery Crew accounts log
// in at the shared /staff-login page. Anything that used to call
// showLogin() here (no session, session expired, logged out) now sends
// the browser there instead.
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
// Longer than admin/owner — this portal runs on delivery crew phones out in
// the field, where the screen naturally goes untouched between stops
// without anyone actually walking away from a shared desktop.

async function logoutDueToInactivity() {
  try { await api('/auth/logout', { method: 'POST', body: { refreshToken: state.refreshToken } }); } catch {}
  goToLogin();
}

startIdleLogout({
  timeoutMs: 45 * 60 * 1000,
  warnBeforeMs: 60 * 1000,
  isActive: () => !!state.accessToken,
  onWarn: () => toast("You'll be logged out in a minute due to inactivity — tap anywhere to stay signed in.", ''),
  onTimeout: logoutDueToInactivity,
});

// ---------- Init ----------

if (state.accessToken && state.user?.role === 'delivery_staff') {
  showApp();
} else if (state.accessToken && state.user) {
  redirectToRolePortal({ accessToken: state.accessToken, refreshToken: state.refreshToken, user: state.user });
} else {
  goToLogin();
}
