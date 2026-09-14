// ============================================================
// Event Layout Designer - a self-service 2D floor-plan tool so any
// customer can sketch their own setup (tables, chairs, tents, stage,
// etc.) to scale, the way they'd sketch it on paper - just draggable.
//
// Standalone page (not part of the app.js SPA) so it can own a full-bleed
// canvas layout. Shares the same localStorage session keys as app.js /
// index.html (accessToken/refreshToken/user, no prefix) so a signed-in
// customer arriving from the dashboard is already "logged in" here too.
// Works fully without an account (local-only autosave) - an account is
// only needed to save a layout to the cloud / attach it to a booking.
// ============================================================

const API = ''; // same-origin, same convention as app.js

// ---------- Session (shared with app.js / index.html) ----------
const session = {
  accessToken: localStorage.getItem('accessToken') || null,
  refreshToken: localStorage.getItem('refreshToken') || null,
  user: JSON.parse(localStorage.getItem('user') || 'null'),
};

function authHeaders() {
  return session.accessToken ? { Authorization: `Bearer ${session.accessToken}` } : {};
}

async function tryRefreshAccessToken() {
  if (!session.refreshToken) return false;
  try {
    const res = await fetch('/auth/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: session.refreshToken }),
    });
    if (!res.ok) return false;
    const data = await res.json();
    session.accessToken = data.accessToken;
    localStorage.setItem('accessToken', data.accessToken);
    return true;
  } catch {
    return false;
  }
}

async function api(path, opts = {}) {
  const doFetch = () => fetch(API + path, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...authHeaders(), ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let res = await doFetch();
  if (res.status === 401 && (await tryRefreshAccessToken())) res = await doFetch();
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(err.error || 'Request failed');
  }
  if (res.status === 204) return null;
  return res.json();
}

function toast(message, type = '') {
  const stack = document.getElementById('toast-stack');
  if (!stack) { console.warn(message); return; }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function uid() {
  return (crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// Browser pages cannot prevent OS-level screenshots, but these guards stop
// the usual in-page capture and copy shortcuts for this protected module.
function installCaptureGuards() {
  document.addEventListener('contextmenu', (event) => event.preventDefault());
  document.addEventListener('dragstart', (event) => event.preventDefault());
  document.addEventListener('selectstart', (event) => event.preventDefault());
  document.addEventListener('copy', (event) => event.preventDefault());
  document.addEventListener('keydown', (event) => {
    const key = event.key.toLowerCase();
    const blocked = event.key === 'PrintScreen'
      || (event.ctrlKey && ['c', 's', 'u'].includes(key))
      || (event.metaKey && ['c', 's', 'u'].includes(key));
    if (blocked) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

// ---------- Catalog ----------
const CHAIR_W = 1.5, CHAIR_H = 1.5, CHAIR_GAP = 0.15;

// `matchNames` lets us cross-check each catalog symbol against the real,
// live rental fleet (GET /inventory/item-types) so the palette can be
// honest about what we can actually deliver vs. what's here purely to
// help you sketch the space. `overlay: true` marks items that are meant
// to sit "over" everything else (a tent roof) rather than compete for
// the same floor space - see isOverlayType()/renders below.
const CATALOG = [
  { type: 'table_4ft', cat: 'Tables', label: '4ft Table', icon: '▭', w: 4, h: 2.5, isTable: true, matchNames: ['4ft table', '4 ft table'] },
  { type: 'table_6ft', cat: 'Tables', label: '6ft Table', icon: '▭', w: 6, h: 2.5, isTable: true, matchNames: ['6ft table', '6 ft table'] },
  { type: 'table_round', cat: 'Tables', label: 'Round Table', icon: '⬤', w: 5, h: 5, isTable: true, round: true, matchNames: ['round table'] },
  { type: 'chair', cat: 'Seating', label: 'Monoblock Chair', icon: '🪑', w: CHAIR_W, h: CHAIR_H, matchNames: ['monoblock chair', 'chair'] },
  { type: 'bench', cat: 'Seating', label: 'Bench / Long Sofa', icon: '🛋️', w: 5, h: 1.5, matchNames: ['bench', 'sofa'] },
  { type: 'tent_10', cat: 'Structures', label: 'Parabolic Tent 10×10', icon: '⛺', w: 10, h: 10, overlay: true, matchNames: ['tent'] },
  { type: 'tent_20', cat: 'Structures', label: 'Parabolic Tent 20×20', icon: '⛺', w: 20, h: 20, overlay: true, matchNames: ['tent'] },
  { type: 'stage', cat: 'Structures', label: 'Stage / Platform', icon: '🎤', w: 8, h: 6, matchNames: ['stage', 'platform'] },
  { type: 'dancefloor', cat: 'Structures', label: 'Dance Floor', icon: '✨', w: 12, h: 12, matchNames: ['dance floor', 'dancefloor'] },
  { type: 'buffet', cat: 'Structures', label: 'Buffet Table', icon: '🍽️', w: 6, h: 2, matchNames: ['buffet'] },
  { type: 'arch', cat: 'Structures', label: 'Entrance / Arch', icon: '🌸', w: 6, h: 1, matchNames: ['arch'] },
  { type: 'cake', cat: 'Structures', label: 'Cake / Gift Table', icon: '🎂', w: 3, h: 2, matchNames: ['cake'] },
  { type: 'label', cat: 'Notes', label: 'Text Label', icon: '🏷️', w: 3, h: 1, planningTool: true },
];
const CATALOG_BY_TYPE = Object.fromEntries(CATALOG.map((c) => [c.type, c]));

const DEFAULT_COLORS = {
  table_4ft: '#C9A26B', table_6ft: '#C9A26B', table_round: '#C9A26B',
  chair: '#7FB3D5', bench: '#A9C4A5',
  tent_10: '#E68A73', tent_20: '#E68A73',
  stage: '#ABA6C9', dancefloor: '#D9A0D0', buffet: '#E3C568',
  arch: '#8FCB9B', cake: '#F2B5C4', label: 'transparent',
};
const SWATCHES = ['#C9A26B', '#7FB3D5', '#E68A73', '#8FCB9B', '#F2B5C4', '#E3C568', '#ABA6C9', '#9AA5B1', '#D9A0D0'];

function isTableType(type) { return CATALOG_BY_TYPE[type]?.isTable; }
function isRoundType(type) { return !!CATALOG_BY_TYPE[type]?.round; }
function isOverlayType(type) { return !!CATALOG_BY_TYPE[type]?.overlay; }
function defaultColorFor(type) { return DEFAULT_COLORS[type] || '#B9C4B0'; }

// ---------- Live rental-fleet availability ----------
// The palette shouldn't just show every shape we can draw - it should be
// honest about which of those shapes are things this business actually
// has in stock to rent out right now (tables/chairs from item_types) vs.
// symbols that only exist to help plan the space (round tables, tents,
// stage, dance floor, etc. aren't tracked as rentable inventory in this
// system yet). We check the public, unauthenticated catalog endpoint so
// this works for guests too, and fail silently if it's unreachable -
// worst case the palette just doesn't show badges yet.
const inventoryStatus = { loaded: false, byType: {} };

async function loadInventoryAvailability() {
  try {
    const list = await api('/inventory/item-types');
    const rows = Array.isArray(list) ? list : [];
    CATALOG.forEach((def) => {
      if (!def.matchNames) return;
      const hit = rows.find((row) => {
        const name = String(row.name || '').toLowerCase();
        return def.matchNames.some((k) => name.includes(k));
      });
      inventoryStatus.byType[def.type] = { offered: !!hit, itemTypeId: hit?.id || null };
    });
  } catch {
    // Non-critical - palette simply won't show availability badges.
  } finally {
    inventoryStatus.loaded = true;
  }
}

// Returns { offered: true|false } once we know, or null before the check
// finishes / for items (like the text label) that aren't rental items at all.
function availabilityFor(type) {
  const def = CATALOG_BY_TYPE[type];
  if (!def || def.planningTool || !inventoryStatus.loaded) return null;
  return inventoryStatus.byType[type] || { offered: false, itemTypeId: null };
}

// ---------- State ----------
const PPF_BASE = 20; // px per ft at 100% zoom

const state = {
  layoutId: null,
  name: 'Untitled layout',
  venue: { w: 40, h: 30, label: '' },
  bookingId: null,
  items: [],
  selectedId: null,
  selectedIds: new Set(), // multi-select group (selectedId is the "primary" - drives the props panel - and is always a member of this set when non-empty)
  zoom: 1,
  showGrid: true,
  snap: true,
  dirty: false,
  measureMode: false,
  measurePoints: [],
};

// Delivery/setup crew can open a customer's saved layout (via the job
// detail screen) purely to see what to build on-site - they never get
// edit rights server-side (see routes/layouts.js), and the UI mirrors
// that: dragging, the palette, and Save/New are all switched off so
// nobody on-site can accidentally change what the customer planned.
const isReadOnly = session.user?.role === 'delivery_staff';

// ---------- Quick-start templates ----------
// One-tap starting points so a first-time customer isn't staring at a
// blank grid - pick one, then drag/resize/add to make it theirs. Seat
// counts are left at each table's own default (syncTable fills them in).
const TEMPLATES = [
  {
    id: 'birthday',
    icon: '🎉',
    label: 'Birthday / Small Party',
    hint: '4 round tables · buffet · cake table',
    venue: { w: 30, h: 24 },
    build: () => [
      mkItem('table_round', 8, 6), mkItem('table_round', 20, 6),
      mkItem('table_round', 8, 16), mkItem('table_round', 20, 16),
      mkItem('buffet', 26, 4), mkItem('cake', 26, 20),
    ],
  },
  {
    id: 'wedding',
    icon: '💍',
    label: 'Wedding Reception',
    hint: '8 round tables · dance floor · stage · buffet',
    venue: { w: 50, h: 40 },
    build: () => [
      mkItem('stage', 25, 5, { w: 12, h: 6 }),
      mkItem('dancefloor', 25, 15),
      ...[10, 20, 30, 40].flatMap((x) => [mkItem('table_round', x, 26), mkItem('table_round', x, 34)]),
      mkItem('buffet', 44, 6), mkItem('cake', 6, 6),
      mkItem('arch', 25, 38, { w: 8, h: 1 }),
    ],
  },
  {
    id: 'seminar',
    icon: '🏢',
    label: 'Seminar / Conference',
    hint: 'Stage up front · rows of long tables facing it',
    venue: { w: 36, h: 30 },
    build: () => {
      const rows = [];
      for (let r = 0; r < 3; r++) {
        for (let c = 0; c < 2; c++) rows.push(mkItem('table_6ft', 10 + c * 16, 12 + r * 5));
      }
      return [mkItem('stage', 18, 3, { w: 14, h: 5 }), ...rows];
    },
  },
  {
    id: 'fiesta',
    icon: '🎊',
    label: 'Fiesta / Long Tables',
    hint: '3 long tables in a row · tent overhead',
    venue: { w: 34, h: 26 },
    build: () => [
      mkItem('tent_20', 17, 13),
      mkItem('table_6ft', 9, 8), mkItem('table_6ft', 17, 8), mkItem('table_6ft', 25, 8),
      mkItem('table_6ft', 9, 18), mkItem('table_6ft', 17, 18), mkItem('table_6ft', 25, 18),
    ],
  },
];

function mkItem(type, x, y, overrides = {}) {
  const def = CATALOG_BY_TYPE[type];
  const item = {
    id: uid(), type, label: '', color: defaultColorFor(type),
    x, y, w: def.w, h: def.h, rotation: 0, ...overrides,
  };
  if (def.isTable) item.seats = seatCapacity(item).defaultSeats;
  return item;
}

function applyTemplate(tpl) {
  if (state.items.length && !confirm(`Start "${tpl.label}"? This replaces everything currently on the canvas (your current layout stays saved in this browser as a separate draft if you already saved it).`)) return;
  state.venue = { w: tpl.venue.w, h: tpl.venue.h, label: state.venue.label };
  state.items = tpl.build();
  state.items.filter((i) => isTableType(i.type)).forEach(syncTable);
  state.selectedId = null;
  state.selectedIds = new Set();
  pushHistory();
  render();
  fitToScreen();
  toast(`Loaded "${tpl.label}" - drag anything to fit your actual space.`, 'ok');
}

let history = [];
let future = [];
const itemEls = {};

function snapshot() {
  return JSON.stringify({ venue: state.venue, items: state.items });
}
function pushHistory() {
  history.push(snapshot());
  if (history.length > 60) history.shift();
  future = [];
  state.dirty = true;
  scheduleLocalSave();
  updateSaveState('Unsaved changes');
}
function restoreSnapshot(json) {
  const data = JSON.parse(json);
  state.venue = data.venue;
  state.items = data.items;
  state.selectedId = null;
  state.selectedIds = new Set();
}
function undo() {
  if (!history.length) return;
  future.push(snapshot());
  restoreSnapshot(history.pop());
  render();
  scheduleLocalSave();
}
function redo() {
  if (!future.length) return;
  history.push(snapshot());
  restoreSnapshot(future.pop());
  render();
  scheduleLocalSave();
}

// ---------- Table seat geometry ----------
function seatCapacity(item) {
  if (isRoundType(item.type)) {
    return { defaultSeats: 8, maxSeats: Math.max(6, Math.round((Math.PI * item.w) / 1.9)) };
  }
  const perSide = Math.max(1, Math.floor(item.w / 2));
  return { defaultSeats: perSide * 2, maxSeats: perSide * 2 + 2 };
}

// Local (un-rotated, table-centered) offsets for each seat slot.
function computeSeatSlots(item) {
  const slots = [];
  if (isRoundType(item.type)) {
    const r = item.w / 2 + CHAIR_H / 2 + CHAIR_GAP;
    const n = item.seats;
    for (let k = 0; k < n; k++) {
      const angle = (k / n) * Math.PI * 2 - Math.PI / 2;
      slots.push({ dx: r * Math.cos(angle), dy: r * Math.sin(angle), rot: (angle * 180) / Math.PI + 90 });
    }
    return slots;
  }
  const perSide = Math.max(1, Math.floor(item.w / 2));
  const sideSeats = Math.min(item.seats, perSide * 2);
  const topCount = Math.ceil(sideSeats / 2);
  const bottomCount = sideSeats - topCount;
  for (let k = 0; k < topCount; k++) {
    const x = -item.w / 2 + (item.w / (topCount + 1)) * (k + 1);
    slots.push({ dx: x, dy: -item.h / 2 - CHAIR_H / 2 - CHAIR_GAP, rot: 0 });
  }
  for (let k = 0; k < bottomCount; k++) {
    const x = -item.w / 2 + (item.w / (bottomCount + 1)) * (k + 1);
    slots.push({ dx: x, dy: item.h / 2 + CHAIR_H / 2 + CHAIR_GAP, rot: 180 });
  }
  const extra = item.seats - sideSeats;
  if (extra >= 1) slots.push({ dx: -item.w / 2 - CHAIR_W / 2 - CHAIR_GAP, dy: 0, rot: 90 });
  if (extra >= 2) slots.push({ dx: item.w / 2 + CHAIR_W / 2 + CHAIR_GAP, dy: 0, rot: 270 });
  return slots;
}

function chairWorldFromTable(table, slot) {
  const rad = ((table.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  return {
    x: table.x + slot.dx * cos - slot.dy * sin,
    y: table.y + slot.dx * sin + slot.dy * cos,
    rotation: ((table.rotation || 0) + slot.rot + 360) % 360,
  };
}

// Adds/removes auto chair items so exactly `table.seats` non-detached
// chairs exist for this table, then repositions all of them.
function syncTable(table) {
  let autoChairs = state.items
    .filter((i) => i.parentTableId === table.id && !i.customPos)
    .sort((a, b) => a.slotIndex - b.slotIndex);
  autoChairs.forEach((c, idx) => { c.slotIndex = idx; });

  while (autoChairs.length < table.seats) {
    const chair = {
      id: uid(), type: 'chair', label: '', color: DEFAULT_COLORS.chair,
      w: CHAIR_W, h: CHAIR_H, x: table.x, y: table.y, rotation: 0,
      parentTableId: table.id, slotIndex: autoChairs.length, customPos: false,
    };
    state.items.push(chair);
    autoChairs.push(chair);
  }
  if (autoChairs.length > table.seats) {
    const remove = new Set(autoChairs.slice(table.seats).map((c) => c.id));
    state.items = state.items.filter((i) => !remove.has(i.id));
    autoChairs = autoChairs.slice(0, table.seats);
  }

  const slots = computeSeatSlots(table);
  autoChairs.forEach((chair, idx) => {
    const slot = slots[idx];
    if (!slot) return;
    Object.assign(chair, chairWorldFromTable(table, slot));
  });
}

function syncAllTables() {
  state.items.filter((i) => isTableType(i.type)).forEach(syncTable);
}

// ---------- Item creation ----------
function centerOfViewport() {
  const vp = document.getElementById('ld-viewport');
  const ppf = PPF_BASE * state.zoom;
  const x = (vp.scrollLeft + vp.clientWidth / 2) / ppf;
  const y = (vp.scrollTop + vp.clientHeight / 2) / ppf;
  return {
    x: Math.min(Math.max(x, 1), Math.max(1, state.venue.w - 1)),
    y: Math.min(Math.max(y, 1), Math.max(1, state.venue.h - 1)),
  };
}

function addItemFromCatalog(type) {
  const def = CATALOG_BY_TYPE[type];
  const { x, y } = centerOfViewport();
  const item = {
    id: uid(), type, label: '', color: defaultColorFor(type),
    x, y, w: def.w, h: def.h, rotation: 0,
  };
  if (def.isTable) {
    item.seats = seatCapacity(item).defaultSeats;
  }
  // Overlay items (tent roofs) go behind whatever's already on the canvas -
  // and, being translucent (see .type-tent_10/.type-tent_20 in the CSS),
  // whatever gets placed on top of them afterwards stays clearly visible.
  if (def.overlay) state.items.unshift(item); else state.items.push(item);
  if (def.isTable) syncTable(item);
  pushHistory();
  render();
  selectItem(item.id);
}

function duplicateItem(id, batch = false) {
  const original = state.items.find((i) => i.id === id);
  if (!original) return null;
  const copy = { ...original, id: uid(), x: original.x + 1, y: original.y + 1 };
  delete copy.parentTableId;
  delete copy.slotIndex;
  copy.customPos = true;
  copy.locked = false; // a duplicate always starts unlocked so it's easy to place
  if (isOverlayType(copy.type)) state.items.unshift(copy); else state.items.push(copy);
  if (isTableType(copy.type)) syncTable(copy);
  if (!batch) {
    pushHistory();
    render();
    selectItem(copy.id);
  }
  return copy.id;
}

function deleteItem(id, batch = false) {
  const item = state.items.find((i) => i.id === id);
  if (!item) return;
  if (item.locked) { if (!batch) toast('That item is locked - unlock it first to delete it.', 'error'); return; }
  if (isTableType(item.type)) {
    // Remove this table and every chair still auto-linked to it.
    state.items = state.items.filter((i) => i.id !== id && !(i.parentTableId === id && !i.customPos));
  } else {
    state.items = state.items.filter((i) => i.id !== id);
    if (item.parentTableId && !item.customPos) {
      const table = state.items.find((i) => i.id === item.parentTableId);
      if (table) { table.seats = Math.max(0, table.seats - 1); syncTable(table); }
    }
  }
  if (state.selectedId === id) state.selectedId = null;
  state.selectedIds.delete(id);
  if (!batch) {
    pushHistory();
    render();
  }
}

function detachChair(chair) {
  chair.customPos = true;
  const table = state.items.find((i) => i.id === chair.parentTableId);
  if (table) { table.seats = Math.max(0, table.seats - 1); syncTable(table); }
}

// ---------- Rendering ----------
function positionElement(item, el) {
  const ppf = PPF_BASE * state.zoom;
  const w = item.w * ppf, h = item.h * ppf;
  el.style.width = `${w}px`;
  el.style.height = `${h}px`;
  el.style.left = `${item.x * ppf - w / 2}px`;
  el.style.top = `${item.y * ppf - h / 2}px`;
  el.style.transform = `rotate(${item.rotation || 0}deg)`;
  el.style.background = item.color === 'transparent' ? 'transparent' : (item.color || defaultColorFor(item.type));
}

function itemDisplayLabel(item) {
  if (item.label) return item.label;
  if (item.type === 'chair') return '';
  return CATALOG_BY_TYPE[item.type]?.icon || '';
}

let knownItemIds = new Set();

function createItemEl(item) {
  const def = CATALOG_BY_TYPE[item.type];
  const el = document.createElement('div');
  el.className = `ld-item type-${item.type}`;
  if (def?.round) el.classList.add('is-round');
  if (item.parentTableId && !item.customPos) el.classList.add('auto-chair');
  if (item.locked) el.classList.add('locked');
  if (!knownItemIds.has(item.id)) el.classList.add('ld-item-enter');
  el.dataset.id = item.id;
  el.textContent = itemDisplayLabel(item);
  el.addEventListener('pointerdown', (e) => onItemPointerDown(e, item));
  if (item.locked) {
    const lockBadge = document.createElement('span');
    lockBadge.className = 'ld-lock-badge';
    lockBadge.textContent = '🔒';
    el.appendChild(lockBadge);
  }
  return el;
}

function render() {
  renderStageSize();
  renderGrid();
  renderItems();
  renderSummary();
  renderPropsPanel();
  document.getElementById('ld-layout-name').value = state.name;
}

function renderStageSize() {
  const ppf = PPF_BASE * state.zoom;
  const stage = document.getElementById('ld-stage');
  stage.style.width = `${state.venue.w * ppf}px`;
  stage.style.height = `${state.venue.h * ppf}px`;
}

function renderGrid() {
  const grid = document.getElementById('ld-grid');
  if (!state.showGrid) { grid.style.backgroundImage = 'none'; return; }
  const ppf = PPF_BASE * state.zoom;
  const minor = 'rgba(10,20,14,0.06)', major = 'rgba(10,20,14,0.14)';
  grid.style.backgroundImage = [
    `linear-gradient(to right, ${major} 1px, transparent 1px)`,
    `linear-gradient(to bottom, ${major} 1px, transparent 1px)`,
    `linear-gradient(to right, ${minor} 1px, transparent 1px)`,
    `linear-gradient(to bottom, ${minor} 1px, transparent 1px)`,
  ].join(',');
  grid.style.backgroundSize = [
    `${5 * ppf}px ${5 * ppf}px`, `${5 * ppf}px ${5 * ppf}px`,
    `${ppf}px ${ppf}px`, `${ppf}px ${ppf}px`,
  ].join(',');
}

function renderItems() {
  const container = document.getElementById('ld-items');
  container.innerHTML = '';
  Object.keys(itemEls).forEach((k) => delete itemEls[k]);
  const overlapIds = computeOverlapIds();
  state.items.forEach((item) => {
    const el = createItemEl(item);
    positionElement(item, el);
    if (overlapIds.has(item.id)) el.classList.add('has-overlap');
    if (isOutOfBounds(item)) el.classList.add('out-of-bounds');
    if (state.selectedIds.has(item.id)) {
      el.classList.add('selected');
      if (state.selectedIds.size === 1) {
        if (!item.locked) {
          const handle = document.createElement('div');
          handle.className = 'ld-rotate-handle';
          handle.addEventListener('pointerdown', (e) => onRotatePointerDown(e, item));
          el.appendChild(handle);
        }
        const tag = document.createElement('div');
        tag.className = 'ld-item-label-tag';
        tag.textContent = isRoundType(item.type) ? `⌀ ${item.w} ft` : `${item.w} × ${item.h} ft`;
        el.appendChild(tag);
      } else {
        el.classList.add('group-selected');
      }
    }
    container.appendChild(el);
    itemEls[item.id] = el;
  });
  knownItemIds = new Set(state.items.map((i) => i.id));
  document.getElementById('ld-empty-state').classList.toggle('hidden', state.items.length > 0);
}

function renderSummary() {
  const counts = {};
  let chairTotal = 0;
  state.items.forEach((i) => {
    counts[i.type] = (counts[i.type] || 0) + 1;
    if (i.type === 'chair') chairTotal++;
  });
  const tableCount = state.items.filter((i) => isTableType(i.type)).length;
  const tentCount = (counts.tent_10 || 0) + (counts.tent_20 || 0);
  const parts = [`Venue: ${state.venue.w} × ${state.venue.h} ft`];
  if (tableCount) parts.push(`${tableCount} table${tableCount === 1 ? '' : 's'}`);
  if (chairTotal) parts.push(`💺 ${chairTotal} guest${chairTotal === 1 ? '' : 's'} seated`);
  if (tentCount) parts.push(`${tentCount} tent${tentCount === 1 ? '' : 's'}`);

  const overlapCount = computeOverlapIds().size;
  const oobCount = state.items.filter(isOutOfBounds).length;
  const summaryEl = document.getElementById('ld-summary');
  summaryEl.innerHTML = '';
  const textSpan = document.createElement('span');
  textSpan.textContent = parts.join(' · ');
  summaryEl.appendChild(textSpan);
  if (overlapCount) {
    const warn = document.createElement('span');
    warn.className = 'ld-summary-warn';
    warn.textContent = ` ⚠ ${overlapCount} item${overlapCount === 1 ? '' : 's'} overlapping`;
    summaryEl.appendChild(warn);
  }
  if (oobCount) {
    const warn = document.createElement('span');
    warn.className = 'ld-summary-warn';
    warn.textContent = ` ⚠ ${oobCount} item${oobCount === 1 ? '' : 's'} outside the area`;
    summaryEl.appendChild(warn);
  }
}

// ---------- Shareable item list ----------
// Turns the current canvas into a plain-text tally so a customer can paste
// it straight into a message/quote request, and staff can quickly see what
// actually needs pulling from stock vs. what's just there for the sketch.
function buildInventoryText() {
  const counts = {};
  state.items.forEach((i) => { counts[i.type] = (counts[i.type] || 0) + 1; });
  const rentable = [];
  const planning = [];
  Object.keys(counts).forEach((type) => {
    const def = CATALOG_BY_TYPE[type];
    if (!def || def.planningTool) return; // text labels aren't rental items
    const line = `${counts[type]} × ${def.label}`;
    const avail = availabilityFor(type);
    if (avail && !avail.offered) planning.push(line); else rentable.push(line);
  });
  const lines = [`${state.name || 'Untitled layout'} - ${state.venue.w} × ${state.venue.h} ft venue`];
  if (rentable.length) { lines.push('', 'Items to rent:'); rentable.forEach((l) => lines.push(`- ${l}`)); }
  if (planning.length) { lines.push('', 'For space planning only - please confirm availability:'); planning.forEach((l) => lines.push(`- ${l}`)); }
  if (!rentable.length && !planning.length) lines.push('', '(No items placed yet.)');
  return lines.join('\n');
}

async function copyInventoryList() {
  const text = buildInventoryText();
  try {
    if (!navigator.clipboard) throw new Error('no clipboard API');
    await navigator.clipboard.writeText(text);
    toast('Item list copied - paste it into a message to us to request a quote.', 'ok');
  } catch {
    toast('Could not copy automatically. Please select and copy the summary bar manually.', 'error');
  }
}

function orderLayoutItems() {
  if (isReadOnly) { toast('Read-only layouts cannot be ordered from this view.', 'error'); return; }
  if (!inventoryStatus.loaded) { toast('Still checking which items are rentable. Please try again in a moment.', ''); return; }

  const counts = {};
  state.items.forEach((item) => { counts[item.type] = (counts[item.type] || 0) + 1; });
  const items = [];
  const planningOnly = [];
  Object.entries(counts).forEach(([type, quantity]) => {
    const def = CATALOG_BY_TYPE[type];
    const avail = availabilityFor(type);
    if (!def || def.planningTool) return;
    if (avail?.offered && avail.itemTypeId) {
      items.push({ item_type_id: Number(avail.itemTypeId), quantity });
    } else {
      planningOnly.push(`${quantity} × ${def.label}`);
    }
  });

  if (!items.length) {
    toast('There are no rentable items in this layout yet. Planning-only items cannot be ordered.', '');
    return;
  }
  const planningNote = planningOnly.length
    ? `\n\nPlanning-only items will not be added because they are not currently available:\n${planningOnly.join('\n')}`
    : '';
  const itemSummary = items.map((line) => {
    const type = Object.keys(counts).find((key) => {
      const avail = availabilityFor(key);
      return avail?.itemTypeId && Number(avail.itemTypeId) === line.item_type_id;
    });
    return `${line.quantity} × ${CATALOG_BY_TYPE[type]?.label || 'rental item'}`;
  }).join('\n');
  if (!confirm(`Add these rentable items to your order?\n\n${itemSummary}${planningNote}`)) return;

  try {
    localStorage.setItem('ld_order_draft_v1', JSON.stringify({
      name: state.name || 'Event layout',
      items,
      planningOnly,
    }));
    window.location.href = '/?layout-order=1';
  } catch {
    toast('Could not prepare the order. Please use the List button to request a quote.', 'error');
  }
}

// ---------- Selection & properties panel ----------
// `additive` is true on a shift/ctrl-click: it adds/removes one item from
// the current group instead of replacing the selection, so a customer can
// build up "these 3 tables" and drag them as one cluster.
function selectItem(id, additive = false) {
  if (additive && state.selectedIds.has(id)) {
    state.selectedIds.delete(id);
    state.selectedId = [...state.selectedIds].pop() || null;
  } else if (additive) {
    state.selectedIds.add(id);
    state.selectedId = id;
  } else {
    state.selectedIds = new Set([id]);
    state.selectedId = id;
  }
  render();
}
function deselect() {
  state.selectedId = null;
  state.selectedIds = new Set();
  render();
}
function deleteSelected() {
  if (state.selectedIds.size > 1) {
    const ids = [...state.selectedIds];
    const lockedCount = ids.filter((id) => state.items.find((i) => i.id === id)?.locked).length;
    ids.forEach((id) => deleteItem(id, true));
    state.selectedId = null;
    state.selectedIds = new Set();
    pushHistory();
    render();
    if (lockedCount) toast(`${lockedCount} locked item${lockedCount === 1 ? ' was' : 's were'} skipped.`, '');
  } else if (state.selectedId) {
    deleteItem(state.selectedId);
  }
}
function duplicateSelected() {
  if (state.selectedIds.size > 1) {
    const newIds = [...state.selectedIds].map((id) => duplicateItem(id, true)).filter(Boolean);
    state.selectedIds = new Set(newIds);
    state.selectedId = newIds[newIds.length - 1] || null;
    pushHistory();
    render();
  } else if (state.selectedId) {
    duplicateItem(state.selectedId);
  }
}

// ---------- Lock & layer order ----------
function toggleLockSelected() {
  const item = state.items.find((i) => i.id === state.selectedId);
  if (!item) return;
  item.locked = !item.locked;
  if (item.locked) { state.selectedIds = new Set([item.id]); } // locking a group selection doesn't make sense; fall back to just this item
  pushHistory();
  render();
  toast(item.locked ? 'Item locked - it won\'t move until you unlock it.' : 'Item unlocked.', 'ok');
}
function bringToFront(id) {
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx === -1) return;
  const [it] = state.items.splice(idx, 1);
  state.items.push(it);
  pushHistory();
  render();
}
function sendToBack(id) {
  const idx = state.items.findIndex((i) => i.id === id);
  if (idx === -1) return;
  const [it] = state.items.splice(idx, 1);
  state.items.unshift(it);
  pushHistory();
  render();
}

function renderPropsPanel() {
  const section = document.getElementById('ld-item-section');
  const multiSection = document.getElementById('ld-multi-section');
  const item = state.items.find((i) => i.id === state.selectedId);
  document.getElementById('ld-venue-w').value = state.venue.w;
  document.getElementById('ld-venue-h').value = state.venue.h;
  document.getElementById('ld-venue-label').value = state.venue.label || '';

  if (state.selectedIds.size > 1) {
    section.hidden = true;
    multiSection.hidden = false;
    document.getElementById('ld-multi-count').textContent =
      `${state.selectedIds.size} items selected. Drag any one of them to move the whole group together.`;
    ['ld-multi-duplicate', 'ld-multi-delete'].forEach((id) => { document.getElementById(id).disabled = isReadOnly; });
    return;
  }
  multiSection.hidden = true;

  if (!item) { section.hidden = true; return; }
  section.hidden = false;

  document.getElementById('ld-item-label').value = item.label || '';
  document.getElementById('ld-item-rotation').value = Math.round(item.rotation || 0);

  const availHint = document.getElementById('ld-item-availability-hint');
  const avail = availabilityFor(item.type);
  if (availHint) {
    if (avail && !avail.offered) {
      availHint.hidden = false;
      availHint.textContent = '📝 Planning symbol - not yet part of our rentable inventory. Great for sketching the space; check with us if you\'d like us to source it for your event.';
    } else {
      availHint.hidden = true;
    }
  }
  if (isReadOnly) {
    ['ld-item-label', 'ld-item-w', 'ld-item-h', 'ld-item-d', 'ld-item-rotation',
      'ld-rotate-ccw', 'ld-rotate-cw', 'ld-seats-minus', 'ld-seats-plus',
      'ld-item-duplicate', 'ld-item-delete', 'ld-item-lock', 'ld-layer-back', 'ld-layer-front'].forEach((id) => { document.getElementById(id).disabled = true; });
  }

  const lockBtn = document.getElementById('ld-item-lock');
  lockBtn.textContent = item.locked ? '🔒 Unlock' : '🔓 Lock';
  if (!isReadOnly) {
    const disableWhenLocked = ['ld-item-w', 'ld-item-h', 'ld-item-d', 'ld-item-rotation', 'ld-rotate-ccw',
      'ld-rotate-cw', 'ld-seats-minus', 'ld-seats-plus', 'ld-layer-back', 'ld-layer-front', 'ld-item-delete'];
    disableWhenLocked.forEach((id) => { document.getElementById(id).disabled = !!item.locked; });
  }

  const round = isRoundType(item.type);
  document.getElementById('ld-item-dims-rect').style.display = round ? 'none' : 'flex';
  document.getElementById('ld-item-dims-round').style.display = round ? 'block' : 'none';
  if (round) {
    document.getElementById('ld-item-d').value = item.w;
  } else {
    document.getElementById('ld-item-w').value = item.w;
    document.getElementById('ld-item-h').value = item.h;
  }

  const seatsRow = document.getElementById('ld-item-seats-row');
  const isTable = isTableType(item.type);
  seatsRow.hidden = !isTable;
  if (isTable) {
    document.getElementById('ld-seats-count').textContent = item.seats;
    const cap = seatCapacity(item);
    document.getElementById('ld-seats-hint').textContent =
      `Comes with ${cap.defaultSeats} by default - add up to ${cap.maxSeats} if you'd like more, or drag any chair off to place it freely.`;
  }

  const swatches = document.getElementById('ld-swatches');
  swatches.innerHTML = '';
  if (item.type !== 'label') {
    SWATCHES.forEach((color) => {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'ld-swatch' + (item.color === color ? ' selected' : '');
      sw.style.background = color;
      if (isReadOnly) sw.disabled = true;
      else sw.addEventListener('click', () => { item.color = color; pushHistory(); render(); });
      swatches.appendChild(sw);
    });
  }
}

// ---------- Marquee (drag-a-box) multi-select ----------
// Click-and-drag on empty canvas to select everything inside the box -
// the fast way to grab "all these tables" before a group move/delete,
// without shift-clicking each one individually.
let marquee = null;
function startMarquee(e) {
  const stage = document.getElementById('ld-stage');
  const rect = stage.getBoundingClientRect();
  const box = document.createElement('div');
  box.className = 'ld-marquee';
  stage.appendChild(box);
  marquee = { startX: e.clientX - rect.left, startY: e.clientY - rect.top, moved: false, box, stageRect: rect };
  document.addEventListener('pointermove', onMarqueeMove);
  document.addEventListener('pointerup', onMarqueeUp, { once: true });
}
function onMarqueeMove(e) {
  if (!marquee) return;
  const x = e.clientX - marquee.stageRect.left, y = e.clientY - marquee.stageRect.top;
  if (Math.abs(x - marquee.startX) > 3 || Math.abs(y - marquee.startY) > 3) marquee.moved = true;
  const left = Math.min(x, marquee.startX), top = Math.min(y, marquee.startY);
  const w = Math.abs(x - marquee.startX), h = Math.abs(y - marquee.startY);
  Object.assign(marquee.box.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
}
function onMarqueeUp(e) {
  document.removeEventListener('pointermove', onMarqueeMove);
  if (!marquee) return;
  const { startX, startY, moved, box, stageRect } = marquee;
  marquee = null;
  box.remove();
  if (!moved) { deselect(); return; }

  const x = e.clientX - stageRect.left, y = e.clientY - stageRect.top;
  const left = Math.min(x, startX), top = Math.min(y, startY);
  const right = Math.max(x, startX), bottom = Math.max(y, startY);
  const ppf = PPF_BASE * state.zoom;

  const hits = state.items.filter((item) => {
    const iLeft = item.x * ppf - (item.w * ppf) / 2, iTop = item.y * ppf - (item.h * ppf) / 2;
    const iRight = iLeft + item.w * ppf, iBottom = iTop + item.h * ppf;
    return iLeft < right && iRight > left && iTop < bottom && iBottom > top;
  });
  if (!hits.length) { deselect(); return; }
  state.selectedIds = new Set(hits.map((i) => i.id));
  state.selectedId = hits[hits.length - 1].id;
  render();
}



function clampToVenue(item) {
  item.x = Math.min(Math.max(item.x, 0), state.venue.w);
  item.y = Math.min(Math.max(item.y, 0), state.venue.h);
}

// ---------- Geometry: overlap & out-of-bounds checks (soft warnings) ----------
// These never block a customer from placing things however they like - real
// events are messy and "close together" is often intentional - they just
// flag it visually so a mistake (two tables stacked on top of each other,
// or a tent hanging off the edge of the actual yard) is easy to spot.
function getItemCorners(item) {
  const hw = item.w / 2, hh = item.h / 2;
  const rad = ((item.rotation || 0) * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  return [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([lx, ly]) => ({
    x: item.x + lx * cos - ly * sin,
    y: item.y + lx * sin + ly * cos,
  }));
}
function satOverlap(cornersA, cornersB) {
  for (const poly of [cornersA, cornersB]) {
    for (let i = 0; i < poly.length; i++) {
      const p1 = poly[i], p2 = poly[(i + 1) % poly.length];
      let ax = -(p2.y - p1.y), ay = p2.x - p1.x;
      const len = Math.hypot(ax, ay) || 1;
      ax /= len; ay /= len;
      let minA = Infinity, maxA = -Infinity, minB = Infinity, maxB = -Infinity;
      cornersA.forEach((c) => { const p = c.x * ax + c.y * ay; minA = Math.min(minA, p); maxA = Math.max(maxA, p); });
      cornersB.forEach((c) => { const p = c.x * ax + c.y * ay; minB = Math.min(minB, p); maxB = Math.max(maxB, p); });
      if (maxA < minB || maxB < minA) return false;
    }
  }
  return true;
}
// Shrink each item a little before testing so items meant to sit flush
// against each other (chairs tucked against a table) don't get flagged.
const OVERLAP_MARGIN_FT = 0.35;
function itemsOverlap(a, b) {
  const shrink = (item) => ({ ...item, w: Math.max(0.1, item.w - OVERLAP_MARGIN_FT), h: Math.max(0.1, item.h - OVERLAP_MARGIN_FT) });
  return satOverlap(getItemCorners(shrink(a)), getItemCorners(shrink(b)));
}
function isRelatedPair(a, b) {
  // A table and its own auto-placed chairs are supposed to touch - don't flag them.
  return a.id === b.parentTableId || b.id === a.parentTableId;
}
function computeOverlapIds() {
  const ids = new Set();
  const relevant = state.items.filter((i) => i.type !== 'label');
  for (let i = 0; i < relevant.length; i++) {
    for (let j = i + 1; j < relevant.length; j++) {
      const a = relevant[i], b = relevant[j];
      if (isRelatedPair(a, b)) continue;
      if (itemsOverlap(a, b)) { ids.add(a.id); ids.add(b.id); }
    }
  }
  return ids;
}
function isOutOfBounds(item) {
  const corners = getItemCorners(item);
  const pad = 0.05;
  return corners.some((c) => c.x < -pad || c.y < -pad || c.x > state.venue.w + pad || c.y > state.venue.h + pad);
}

function onItemPointerDown(e, item) {
  if (e.button !== undefined && e.button !== 0) return;
  e.stopPropagation();
  if (state.measureMode) { onMeasureClick(e); return; }
  const additive = e.shiftKey || e.ctrlKey || e.metaKey;
  selectItem(item.id, additive);
  if (isReadOnly) return; // crew can select/inspect an item, just not move it
  if (additive) return; // a shift/ctrl-click only changes selection, it doesn't start a drag
  if (item.locked) return; // locked items can be selected/inspected but not dragged

  const ppf = PPF_BASE * state.zoom;
  // Drag every item currently in the selection group together, so a
  // customer can move "these 3 tables" as one cluster instead of one at
  // a time. If the clicked item wasn't already part of a group, the
  // selectItem() call above already collapsed the selection down to just
  // this one item, so this naturally still works for a normal single drag.
  const groupIds = state.selectedIds.has(item.id) ? [...state.selectedIds] : [item.id];
  drag = {
    id: item.id, startPx: e.clientX, startPy: e.clientY,
    startX: item.x, startY: item.y, moved: false, ppf, blocked: false,
    group: groupIds.map((id) => {
      const gi = state.items.find((i) => i.id === id);
      return (gi && !gi.locked) ? { id, startX: gi.x, startY: gi.y } : null;
    }).filter(Boolean),
  };
  const el = itemEls[item.id];
  el?.setPointerCapture?.(e.pointerId);
  // Every item that will actually move this drag (the group, minus any
  // locked members) gets .dragging so its position transition is suspended -
  // otherwise only the finger-held item would track the pointer crisply
  // while the rest of the group lagged behind on an eased transition.
  drag.group.forEach((g) => itemEls[g.id]?.classList.add('dragging'));
  document.addEventListener('pointermove', onItemPointerMove);
  document.addEventListener('pointerup', onItemPointerUp, { once: true });
}

// ---------- Alignment guides (Figma/PowerPoint-style "smart guides") ----------
// While dragging a single item, snap its center/edges to the center/edges of
// other items on the canvas and show a thin guide line, so lining up two
// tables or centering a stage is exact instead of eyeballed.
const GUIDE_THRESHOLD_PX = 6;
function findAlignmentSnap(dragItem, x, y) {
  const ppf = PPF_BASE * state.zoom;
  const others = state.items.filter((i) => i.id !== dragItem.id && i.type !== 'label' && !(i.parentTableId === dragItem.id));
  const candX = []; // { value, guideAt }
  const candY = [];
  others.forEach((o) => {
    candX.push(o.x - o.w / 2, o.x, o.x + o.w / 2);
    candY.push(o.y - o.h / 2, o.y, o.y + o.h / 2);
  });
  const myXs = [x - dragItem.w / 2, x, x + dragItem.w / 2];
  const myYs = [y - dragItem.h / 2, y, y + dragItem.h / 2];

  let bestX = null, bestXDelta = Infinity;
  myXs.forEach((mx) => candX.forEach((cx) => {
    const d = Math.abs((mx - cx) * ppf);
    if (d < GUIDE_THRESHOLD_PX && d < bestXDelta) { bestXDelta = d; bestX = { snappedX: x + (cx - mx), guideAt: cx }; }
  }));
  let bestY = null, bestYDelta = Infinity;
  myYs.forEach((my) => candY.forEach((cy) => {
    const d = Math.abs((my - cy) * ppf);
    if (d < GUIDE_THRESHOLD_PX && d < bestYDelta) { bestYDelta = d; bestY = { snappedY: y + (cy - my), guideAt: cy }; }
  }));
  return { bestX, bestY };
}
function renderGuides(vLine, hLine) {
  const container = document.getElementById('ld-guides');
  container.innerHTML = '';
  const ppf = PPF_BASE * state.zoom;
  if (vLine != null) {
    const el = document.createElement('div');
    el.className = 'ld-guide ld-guide-v';
    el.style.left = `${vLine * ppf}px`;
    container.appendChild(el);
  }
  if (hLine != null) {
    const el = document.createElement('div');
    el.className = 'ld-guide ld-guide-h';
    el.style.top = `${hLine * ppf}px`;
    container.appendChild(el);
  }
}
function clearGuides() {
  const container = document.getElementById('ld-guides');
  if (container) container.innerHTML = '';
}

function onItemPointerMove(e) {
  if (!drag) return;
  const item = state.items.find((i) => i.id === drag.id);
  if (!item) return;
  const dxPx = e.clientX - drag.startPx, dyPx = e.clientY - drag.startPy;
  if (Math.abs(dxPx) > 3 || Math.abs(dyPx) > 3) drag.moved = true;
  if (!drag.moved) return;

  // Snap the primary dragged item, then apply that exact same effective
  // offset to the rest of the group - keeps everyone's relative spacing
  // intact instead of each item snapping to its own nearest half-foot.
  let x = drag.startX + dxPx / drag.ppf;
  let y = drag.startY + dyPx / drag.ppf;
  if (state.snap) { x = Math.round(x * 2) / 2; y = Math.round(y * 2) / 2; }

  // Alignment guides only make sense when dragging a single item - a group
  // drag preserves relative spacing instead (see effDx/effDy below).
  if (drag.group.length === 1) {
    const { bestX, bestY } = findAlignmentSnap(item, x, y);
    if (bestX) x = bestX.snappedX;
    if (bestY) y = bestY.snappedY;
    renderGuides(bestX ? bestX.guideAt : null, bestY ? bestY.guideAt : null);
  } else {
    clearGuides();
  }

  const effDx = x - drag.startX, effDy = y - drag.startY;
  let blocked = false;

  drag.group.forEach((g) => {
    const gItem = state.items.find((i) => i.id === g.id);
    if (!gItem) return;
    const rawX = g.startX + effDx, rawY = g.startY + effDy;
    gItem.x = rawX;
    gItem.y = rawY;
    clampToVenue(gItem);
    if (gItem.x !== rawX || gItem.y !== rawY) blocked = true;

    // A manual drag on an auto-generated chair detaches it from its table.
    if (gItem.parentTableId && !gItem.customPos) detachChair(gItem);

    const el = itemEls[gItem.id];
    if (el) positionElement(gItem, el);
    if (isTableType(gItem.type)) {
      syncTable(gItem);
      state.items.filter((i) => i.parentTableId === gItem.id && !i.customPos).forEach((chair) => {
        const chairEl = itemEls[chair.id];
        if (chairEl) { chairEl.classList.add('dragging'); positionElement(chair, chairEl); }
      });
    }
  });
  drag.blocked = blocked;
}

function onItemPointerUp() {
  document.removeEventListener('pointermove', onItemPointerMove);
  const wasDrag = drag?.moved;
  const id = drag?.id;
  const wasBlocked = drag?.blocked;
  // Clean up .dragging from every element it was applied to - the group
  // members plus any auto-chairs that rode along with a moving table.
  if (drag) {
    drag.group.forEach((g) => {
      itemEls[g.id]?.classList.remove('dragging');
      state.items.filter((i) => i.parentTableId === g.id && !i.customPos)
        .forEach((chair) => itemEls[chair.id]?.classList.remove('dragging'));
    });
  }
  drag = null;
  clearGuides();
  const el = id ? itemEls[id] : null;
  if (wasBlocked && el) {
    el.classList.add('ld-item-blocked');
    setTimeout(() => el.classList.remove('ld-item-blocked'), 320);
  }
  if (wasDrag) { pushHistory(); render(); }
}

let rotateDrag = null;
function onRotatePointerDown(e, item) {
  e.stopPropagation();
  if (isReadOnly || item.locked) return;
  const el = itemEls[item.id];
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
  rotateDrag = { id: item.id, cx, cy };
  el.classList.add('dragging'); // suspend the position/transform transition while actively rotating
  document.addEventListener('pointermove', onRotatePointerMove);
  document.addEventListener('pointerup', onRotatePointerUp, { once: true });
}
function onRotatePointerMove(e) {
  if (!rotateDrag) return;
  const item = state.items.find((i) => i.id === rotateDrag.id);
  if (!item) return;
  let angle = (Math.atan2(e.clientY - rotateDrag.cy, e.clientX - rotateDrag.cx) * 180) / Math.PI + 90;
  angle = (angle + 360) % 360;
  if (state.snap) angle = Math.round(angle / 15) * 15 % 360;
  item.rotation = angle;
  const el = itemEls[item.id];
  if (el) positionElement(item, el);
  if (isTableType(item.type)) {
    syncTable(item);
    state.items.filter((i) => i.parentTableId === item.id && !i.customPos).forEach((chair) => {
      const chairEl = itemEls[chair.id];
      if (chairEl) { chairEl.classList.add('dragging'); positionElement(chair, chairEl); }
    });
  }
}
function onRotatePointerUp() {
  document.removeEventListener('pointermove', onRotatePointerMove);
  if (rotateDrag) {
    const item = state.items.find((i) => i.id === rotateDrag.id);
    itemEls[rotateDrag.id]?.classList.remove('dragging');
    if (item) state.items.filter((i) => i.parentTableId === item.id && !i.customPos)
      .forEach((chair) => itemEls[chair.id]?.classList.remove('dragging'));
  }
  rotateDrag = null;
  pushHistory();
  render();
}

// ---------- Measure tool ----------
// A quick way to check a walkway width or the gap between two setups without
// leaving the tool - click two points and read the distance in feet.
function toggleMeasureMode() {
  state.measureMode = !state.measureMode;
  state.measurePoints = [];
  clearMeasureLine();
  const btn = document.getElementById('ld-measure');
  btn.classList.toggle('active', state.measureMode);
  document.getElementById('ld-stage').classList.toggle('measuring', state.measureMode);
  document.getElementById('ld-hint').textContent = state.measureMode
    ? 'Measure mode: click two points on the canvas to see the distance between them (in feet). Click the ruler icon again to exit.'
    : 'Tap an item on the left to add it, then drag it into place. Shift-click or drag a box around items to select several and move them together.';
}
function clearMeasureLine() {
  const el = document.getElementById('ld-measure-line');
  if (el) el.remove();
}
function stagePointToFeet(e) {
  const stage = document.getElementById('ld-stage');
  const rect = stage.getBoundingClientRect();
  const ppf = PPF_BASE * state.zoom;
  return { x: (e.clientX - rect.left) / ppf, y: (e.clientY - rect.top) / ppf };
}
function onMeasureClick(e) {
  const pt = stagePointToFeet(e);
  state.measurePoints.push(pt);
  if (state.measurePoints.length > 2) state.measurePoints = [pt];
  if (state.measurePoints.length === 2) drawMeasureLine();
  else clearMeasureLine();
}
function drawMeasureLine() {
  clearMeasureLine();
  const [a, b] = state.measurePoints;
  const ppf = PPF_BASE * state.zoom;
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const wrap = document.createElement('div');
  wrap.id = 'ld-measure-line';
  wrap.className = 'ld-measure-line';
  const x1 = a.x * ppf, y1 = a.y * ppf, x2 = b.x * ppf, y2 = b.y * ppf;
  const len = Math.hypot(x2 - x1, y2 - y1);
  const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
  wrap.style.left = `${x1}px`;
  wrap.style.top = `${y1}px`;
  wrap.style.width = `${len}px`;
  wrap.style.transform = `rotate(${angle}deg)`;
  const label = document.createElement('span');
  label.className = 'ld-measure-label';
  label.textContent = `${dist.toFixed(1)} ft`;
  wrap.appendChild(label);
  document.getElementById('ld-stage').appendChild(wrap);
}

// ---------- PNG export ----------
// Draws the current layout onto an off-screen canvas at a fixed, print-quality
// scale (independent of the on-screen zoom) so customers can save/share an
// image on Messenger, Viber, etc. without needing to print or screenshot.
// The scale is capped by venue size so a huge (e.g. 300x300ft) area can't
// balloon into a many-megapixel canvas that crashes on a phone.
const EXPORT_PPF_MAX = 26;
const EXPORT_MAX_CANVAS_DIM = 2600;
const EXPORT_PAD = 60;
function drawItemOnCanvas(ctx, item, ppf) {
  ctx.save();
  ctx.translate(item.x * ppf, item.y * ppf);
  ctx.rotate(((item.rotation || 0) * Math.PI) / 180);
  const w = item.w * ppf, h = item.h * ppf;
  const fill = item.color === 'transparent' ? null : (item.color || defaultColorFor(item.type));
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = 'rgba(0,0,0,0.4)';
  if (isRoundType(item.type)) {
    ctx.beginPath();
    ctx.arc(0, 0, w / 2, 0, Math.PI * 2);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    ctx.stroke();
  } else {
    const r = item.type === 'chair' ? Math.min(6, w / 4) : (item.type === 'arch' ? h : 3);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(-w / 2, -h / 2, w, h, r); else ctx.rect(-w / 2, -h / 2, w, h);
    if (item.type === 'label') { ctx.setLineDash([4, 3]); ctx.strokeStyle = 'rgba(0,0,0,0.55)'; }
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    ctx.stroke();
    ctx.setLineDash([]);
  }
  const label = itemDisplayLabel(item);
  if (label) {
    ctx.fillStyle = 'rgba(0,0,0,0.75)';
    ctx.font = `${item.type === 'chair' ? 10 : 11}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.rotate(-((item.rotation || 0) * Math.PI) / 180); // keep text upright
    ctx.fillText(label.length > 22 ? `${label.slice(0, 20)}…` : label, 0, 0);
  }
  ctx.restore();
}
// Add one subtle attribution label to the exported image.
function drawExportWatermark(ctx, width, height) {
  ctx.save();
  ctx.globalAlpha = 0.24;
  ctx.fillStyle = '#0C3B2A';
  ctx.font = '700 30px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.translate(width / 2, height / 2);
  ctx.rotate(-Math.PI / 7);
  ctx.fillText('Backyard Events Rental', 0, 0);
  ctx.restore();
}
async function exportPNG() {
  try {
    const longSide = Math.max(state.venue.w, state.venue.h);
    const ppf = Math.min(EXPORT_PPF_MAX, (EXPORT_MAX_CANVAS_DIM - EXPORT_PAD * 2) / longSide);
    const canvas = document.createElement('canvas');
    canvas.width = state.venue.w * ppf + EXPORT_PAD * 2;
    canvas.height = state.venue.h * ppf + EXPORT_PAD * 2 + 46;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fbfcf9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    ctx.fillStyle = '#0C3B2A';
    ctx.font = '700 18px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(state.name || 'Event layout', EXPORT_PAD, 14);
    ctx.font = '12px sans-serif';
    ctx.fillStyle = '#666';
    const venueBit = state.venue.label ? `${state.venue.label} · ` : '';
    ctx.fillText(`${venueBit}${state.venue.w} × ${state.venue.h} ft · Exported ${new Date().toLocaleDateString()}`, EXPORT_PAD, 34);

    ctx.save();
    ctx.translate(EXPORT_PAD, EXPORT_PAD + 46);
    ctx.strokeStyle = '#c9cfc4';
    ctx.lineWidth = 2;
    ctx.strokeRect(0, 0, state.venue.w * ppf, state.venue.h * ppf);
    ctx.beginPath();
    ctx.rect(0, 0, state.venue.w * ppf, state.venue.h * ppf);
    ctx.clip();
    state.items.forEach((item) => drawItemOnCanvas(ctx, item, ppf));
    ctx.restore();

    drawExportWatermark(ctx, canvas.width, canvas.height);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('Could not generate image');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(state.name || 'event-layout').replace(/[^a-z0-9\-_ ]/gi, '').trim() || 'event-layout'}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    toast('Layout exported as an image!', 'ok');
  } catch (err) {
    toast(err.message || 'Could not export image', 'error');
  }
}

// ---------- Zoom ----------
function setZoom(z) {
  state.zoom = Math.min(Math.max(z, 0.3), 2.5);
  render();
  document.getElementById('ld-zoom-label').textContent = `${Math.round(state.zoom * 100)}%`;
}
function fitToScreen() {
  const vp = document.getElementById('ld-viewport');
  const availW = vp.clientWidth - 60, availH = vp.clientHeight - 60;
  const z = Math.min(availW / (state.venue.w * PPF_BASE), availH / (state.venue.h * PPF_BASE));
  setZoom(Math.min(Math.max(z, 0.3), 1.5));
}

// ---------- Mobile pinch-to-zoom ----------
// Two-finger pinch on empty canvas area zooms in/out, same as pinching a map.
// Scoped to touches that start on the empty stage (not on an item being
// dragged) so it never fights with moving a table with one finger.
const pinchState = { pointers: new Map(), startDist: null, startZoom: null };
function pinchDist() {
  const pts = [...pinchState.pointers.values()];
  return pts.length === 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : null;
}
function setupPinchZoom() {
  const stage = document.getElementById('ld-stage');
  const isEmptyTarget = (t) => ['ld-stage', 'ld-grid', 'ld-items', 'ld-guides'].includes(t.id);
  stage.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || drag) return;
    if (!isEmptyTarget(e.target)) return;
    pinchState.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchState.pointers.size === 2) {
      pinchState.startDist = pinchDist();
      pinchState.startZoom = state.zoom;
      if (marquee) { marquee.box.remove(); marquee = null; } // a real pinch, not a marquee drag
    }
  });
  window.addEventListener('pointermove', (e) => {
    if (!pinchState.pointers.has(e.pointerId)) return;
    pinchState.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinchState.pointers.size === 2 && pinchState.startDist) {
      const d = pinchDist();
      if (d) setZoom(pinchState.startZoom * (d / pinchState.startDist));
    }
  });
  const release = (e) => {
    pinchState.pointers.delete(e.pointerId);
    if (pinchState.pointers.size < 2) { pinchState.startDist = null; pinchState.startZoom = null; }
  };
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
}

// ---------- Local autosave (works without an account) ----------
const LOCAL_KEY = 'ld_draft_v1';
const scheduleLocalSave = debounce(() => {
  try {
    localStorage.setItem(LOCAL_KEY, JSON.stringify({
      layoutId: state.layoutId, name: state.name, venue: state.venue,
      bookingId: state.bookingId, items: state.items,
    }));
  } catch { /* storage full/unavailable - local autosave is best-effort */ }
}, 500);

function loadLocalDraft() {
  try {
    const raw = localStorage.getItem(LOCAL_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function updateSaveState(text) {
  document.getElementById('ld-save-state').textContent = text;
}

// ---------- Local version history (safety net beyond in-session undo) ----------
// Undo/redo only lives as long as the tab does. This keeps up to 5 timestamped
// checkpoints of the layout in this browser, so a customer who closes the tab,
// comes back tomorrow, and doesn't like where they left things can still get
// back an earlier version - without needing an account or a server change.
const VERSIONS_KEY = 'ld_versions_v1';
const MAX_VERSIONS = 5;
const CHECKPOINT_INTERVAL_MS = 90 * 1000;
let lastCheckpointSnapshot = null;

function loadVersions() {
  try { return JSON.parse(localStorage.getItem(VERSIONS_KEY) || '[]'); } catch { return []; }
}
function saveVersions(list) {
  try { localStorage.setItem(VERSIONS_KEY, JSON.stringify(list.slice(0, MAX_VERSIONS))); } catch { /* best-effort */ }
}
function pushVersionCheckpoint(force = false) {
  const snap = snapshot();
  if (!force && snap === lastCheckpointSnapshot) return; // nothing changed, don't clutter history
  if (!state.items.length && !force) return;
  lastCheckpointSnapshot = snap;
  const versions = loadVersions();
  versions.unshift({ t: Date.now(), name: state.name, venue: state.venue, items: state.items });
  saveVersions(versions);
}
setInterval(() => { if (state.dirty) pushVersionCheckpoint(); }, CHECKPOINT_INTERVAL_MS);

function timeAgo(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} hr${h === 1 ? '' : 's'} ago`;
  const d = Math.floor(h / 24);
  return `${d} day${d === 1 ? '' : 's'} ago · ${new Date(ts).toLocaleDateString()}`;
}
function openHistoryModal() {
  openModal('ld-history-modal');
  const list = document.getElementById('ld-history-list');
  const versions = loadVersions();
  if (!versions.length) {
    list.innerHTML = '<p class="ld-layouts-empty">No earlier versions saved yet on this device - they\'ll appear here as you keep editing.</p>';
    return;
  }
  list.innerHTML = '';
  versions.forEach((v, idx) => {
    const row = document.createElement('div');
    row.className = 'ld-layout-row';
    const itemCount = (v.items || []).length;
    row.innerHTML = `
      <div class="ld-layout-row-main">
        <div class="ld-layout-row-name"></div>
        <div class="ld-layout-row-meta"></div>
      </div>
      <button type="button" class="ld-btn" data-restore>${idx === 0 ? 'View' : 'Restore'}</button>`;
    row.querySelector('.ld-layout-row-name').textContent = v.name || 'Untitled layout';
    row.querySelector('.ld-layout-row-meta').textContent = `${itemCount} item${itemCount === 1 ? '' : 's'} · ${timeAgo(v.t)}`;
    row.querySelector('[data-restore]').addEventListener('click', (e) => {
      e.stopPropagation();
      if (!confirm('Restore this version? Your current canvas will be replaced (but is still in Undo history for this session).')) return;
      pushHistory(); // so the pre-restore state can still be undone within this session
      state.venue = v.venue;
      state.items = v.items;
      state.selectedId = null;
      state.selectedIds = new Set();
      pushHistory();
      render();
      fitToScreen();
      closeModal('ld-history-modal');
      toast('Version restored.', 'ok');
    });
    list.appendChild(row);
  });
}

// ---------- Cloud save/load ----------
async function saveLayout() {
  if (!session.accessToken) { openModal('ld-login-modal'); return; }
  const payload = {
    name: state.name.trim() || 'Untitled layout',
    layout_data: { venue: state.venue, items: state.items },
    booking_id: state.bookingId || null,
  };
  try {
    const res = state.layoutId
      ? await api(`/layouts/${state.layoutId}`, { method: 'PUT', body: payload })
      : await api('/layouts', { method: 'POST', body: payload });
    state.layoutId = res.id;
    state.dirty = false;
    scheduleLocalSave();
    pushVersionCheckpoint(true);
    updateSaveState('Saved just now');
    toast('Layout saved!', 'ok');
    const url = new URL(window.location.href);
    url.searchParams.set('id', res.id);
    window.history.replaceState(null, '', url.toString());
  } catch (err) {
    toast(err.message || 'Could not save your layout', 'error');
  }
}

async function loadLayoutById(id) {
  try {
    const res = await api(`/layouts/${id}`);
    state.layoutId = res.id;
    state.name = res.name;
    state.bookingId = res.booking_id;
    state.venue = res.layout_data?.venue || { w: 40, h: 30, label: '' };
    state.items = res.layout_data?.items || [];
    state.selectedId = null;
    state.selectedIds = new Set();
    history = []; future = [];
    render();
    fitToScreen();
    updateSaveState(`Saved ${new Date(res.updated_at).toLocaleString()}`);
  } catch (err) {
    toast(err.message || 'Could not load that layout', 'error');
  }
}

async function openMyLayouts() {
  openModal('ld-layouts-modal');
  const list = document.getElementById('ld-layouts-list');
  if (!session.accessToken) {
    list.innerHTML = '<p class="ld-layouts-empty">Log in to see layouts you\'ve saved to your account.</p>';
    return;
  }
  list.innerHTML = '<p class="ld-layouts-empty">Loading…</p>';
  try {
    const layouts = await api('/layouts');
    if (!layouts.length) {
      list.innerHTML = '<p class="ld-layouts-empty">No saved layouts yet - design one and hit Save.</p>';
      return;
    }
    list.innerHTML = '';
    layouts.forEach((l) => {
      const row = document.createElement('div');
      row.className = 'ld-layout-row';
      row.innerHTML = `
        <div class="ld-layout-row-main">
          <div class="ld-layout-row-name"></div>
          <div class="ld-layout-row-meta"></div>
        </div>
        <button type="button" class="ld-layout-row-del" title="Delete">🗑</button>`;
      row.querySelector('.ld-layout-row-name').textContent = l.name;
      row.querySelector('.ld-layout-row-meta').textContent =
        `${l.item_count} item${l.item_count === 1 ? '' : 's'} · updated ${new Date(l.updated_at).toLocaleDateString()}`;
      row.addEventListener('click', () => { loadLayoutById(l.id); closeModal('ld-layouts-modal'); });
      row.querySelector('.ld-layout-row-del').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Delete "${l.name}"? This can't be undone.`)) return;
        try {
          await api(`/layouts/${l.id}`, { method: 'DELETE' });
          if (state.layoutId === l.id) newLayout(true);
          openMyLayouts();
        } catch (err) { toast(err.message || 'Could not delete', 'error'); }
      });
      list.appendChild(row);
    });
  } catch (err) {
    list.innerHTML = `<p class="ld-layouts-empty">${err.message || 'Could not load your layouts.'}</p>`;
  }
}

function newLayout(skipConfirm) {
  if (!skipConfirm && state.items.length && !confirm('Start a new layout? Your current one will stay saved in this browser but this clears the canvas.')) return;
  state.layoutId = null;
  state.name = 'Untitled layout';
  state.venue = { w: 40, h: 30, label: '' };
  state.bookingId = null;
  state.items = [];
  state.selectedId = null;
  state.selectedIds = new Set();
  history = []; future = [];
  render();
  fitToScreen();
  updateSaveState('Not saved yet');
  const url = new URL(window.location.href);
  url.searchParams.delete('id');
  window.history.replaceState(null, '', url.toString());
}

// ---------- Bookings dropdown ----------
async function loadBookingsDropdown() {
  const select = document.getElementById('ld-booking-select');
  if (!session.accessToken || session.user?.role !== 'customer') return;
  try {
    const bookings = await api('/bookings');
    bookings.forEach((b) => {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = `${b.event_date} - ${b.status}`;
      select.appendChild(opt);
    });
    if (state.bookingId) select.value = state.bookingId;
  } catch { /* non-critical - dropdown just stays with the default option */ }
}

// ---------- Modals ----------
function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }

// ---------- Wiring ----------
function renderPalette() {
  const scroll = document.getElementById('ld-palette-scroll');
  scroll.innerHTML = '';

  // Only show the "what's actually rentable" legend once we've heard back
  // from the server and there's at least one planning-only symbol to
  // explain - no point showing it before we know, or if everything in
  // the catalog happens to be real stock.
  const anyPlanningOnly = CATALOG.some((d) => availabilityFor(d.type)?.offered === false);
  if (anyPlanningOnly) {
    const legend = document.createElement('p');
    legend.className = 'ld-palette-legend';
    legend.innerHTML = 'Items marked <span class="ld-palette-badge ld-palette-badge-planning">Planning only</span> aren\'t part of our rentable fleet yet. Use them to sketch the space - just check with us before assuming we can supply them.';
    scroll.appendChild(legend);
  }

  const tplLabel = document.createElement('div');
  tplLabel.className = 'ld-cat-label';
  tplLabel.textContent = 'Quick Start';
  scroll.appendChild(tplLabel);
  TEMPLATES.forEach((tpl) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ld-palette-item ld-palette-template';
    btn.innerHTML = `<span class="ld-palette-icon">${tpl.icon}</span><span><span>${tpl.label}</span><span class="ld-palette-dims">${tpl.hint}</span></span>`;
    btn.addEventListener('click', () => {
      applyTemplate(tpl);
      if (window.innerWidth <= 900) document.getElementById('ld-palette').classList.remove('open');
    });
    scroll.appendChild(btn);
  });

  const cats = [...new Set(CATALOG.map((c) => c.cat))];
  cats.forEach((cat) => {
    const label = document.createElement('div');
    label.className = 'ld-cat-label';
    label.textContent = cat;
    scroll.appendChild(label);
    CATALOG.filter((c) => c.cat === cat).forEach((def) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ld-palette-item';
      const dims = def.round ? `⌀ ${def.w} ft` : `${def.w} × ${def.h} ft`;
      const avail = availabilityFor(def.type);
      const badge = avail && !avail.offered
        ? '<span class="ld-palette-badge ld-palette-badge-planning" title="Space-planning symbol - not yet part of our rentable inventory. Ask us if you need this for your event.">Planning only</span>'
        : '';
      btn.innerHTML = `<span class="ld-palette-icon">${def.icon}</span><span><span>${def.label}${badge}</span><span class="ld-palette-dims">${dims}</span></span>`;
      btn.addEventListener('click', () => {
        addItemFromCatalog(def.type);
        if (window.innerWidth <= 900) document.getElementById('ld-palette').classList.remove('open');
      });
      scroll.appendChild(btn);
    });
  });
}

function wireEvents() {
  setupPinchZoom();
  document.getElementById('ld-stage').addEventListener('pointerdown', (e) => {
    if (e.target.id === 'ld-stage' || e.target.id === 'ld-grid' || e.target.id === 'ld-items') {
      if (state.measureMode) { onMeasureClick(e); return; }
      if (isReadOnly) { deselect(); return; }
      startMarquee(e);
    }
  });

  document.getElementById('ld-layout-name').addEventListener('input', (e) => {
    state.name = e.target.value; state.dirty = true; scheduleLocalSave(); updateSaveState('Unsaved changes');
  });
  document.getElementById('ld-btn-save').addEventListener('click', saveLayout);
  document.getElementById('ld-btn-myLayouts').addEventListener('click', openMyLayouts);
  document.getElementById('ld-btn-new').addEventListener('click', () => newLayout(false));

  document.getElementById('ld-zoom-in').addEventListener('click', () => setZoom(state.zoom + 0.15));
  document.getElementById('ld-zoom-out').addEventListener('click', () => setZoom(state.zoom - 0.15));
  document.getElementById('ld-zoom-fit').addEventListener('click', fitToScreen);

  document.getElementById('ld-toggle-grid').addEventListener('change', (e) => { state.showGrid = e.target.checked; render(); });
  document.getElementById('ld-toggle-snap').addEventListener('change', (e) => { state.snap = e.target.checked; });

  document.getElementById('ld-undo').addEventListener('click', undo);
  document.getElementById('ld-redo').addEventListener('click', redo);
  document.getElementById('ld-duplicate').addEventListener('click', () => (state.selectedId || state.selectedIds.size) && duplicateSelected());
  document.getElementById('ld-delete').addEventListener('click', () => (state.selectedId || state.selectedIds.size) && deleteSelected());
  document.getElementById('ld-item-duplicate').addEventListener('click', () => state.selectedId && duplicateItem(state.selectedId));
  document.getElementById('ld-item-delete').addEventListener('click', () => state.selectedId && deleteItem(state.selectedId));
  document.getElementById('ld-multi-duplicate').addEventListener('click', duplicateSelected);
  document.getElementById('ld-multi-delete').addEventListener('click', deleteSelected);
  document.getElementById('ld-print').addEventListener('click', () => {
    const header = document.getElementById('ld-print-header');
    const venueBit = state.venue.label ? `${esc(state.venue.label)} · ` : '';
    header.innerHTML = `<h2>${esc(state.name || 'Event layout')}</h2><p>${venueBit}${state.venue.w} × ${state.venue.h} ft · Printed ${new Date().toLocaleDateString()}</p>`;
    window.print();
  });

  document.getElementById('ld-toggle-palette').addEventListener('click', () => document.getElementById('ld-palette').classList.toggle('open'));
  document.getElementById('ld-toggle-props').addEventListener('click', () => document.getElementById('ld-props').classList.toggle('open'));

  document.getElementById('ld-venue-w').addEventListener('change', (e) => {
    state.venue.w = Math.min(Math.max(Number(e.target.value) || 1, 5), 300);
    state.items.forEach(clampToVenue);
    syncAllTables();
    pushHistory(); render();
  });
  document.getElementById('ld-venue-h').addEventListener('change', (e) => {
    state.venue.h = Math.min(Math.max(Number(e.target.value) || 1, 5), 300);
    state.items.forEach(clampToVenue);
    syncAllTables();
    pushHistory(); render();
  });
  document.getElementById('ld-venue-label').addEventListener('input', (e) => { state.venue.label = e.target.value; pushHistory(); });
  document.getElementById('ld-booking-select').addEventListener('change', (e) => {
    state.bookingId = e.target.value ? Number(e.target.value) : null;
    state.dirty = true; scheduleLocalSave();
  });

  document.getElementById('ld-item-label').addEventListener('input', (e) => {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (item) { item.label = e.target.value; const el = itemEls[item.id]; if (el) el.textContent = itemDisplayLabel(item); state.dirty = true; scheduleLocalSave(); }
  });
  document.getElementById('ld-item-w').addEventListener('change', (e) => resizeSelected('w', e.target.value));
  document.getElementById('ld-item-h').addEventListener('change', (e) => resizeSelected('h', e.target.value));
  document.getElementById('ld-item-d').addEventListener('change', (e) => {
    resizeSelected('w', e.target.value);
    resizeSelected('h', e.target.value);
  });
  document.getElementById('ld-item-rotation').addEventListener('input', (e) => {
    const item = state.items.find((i) => i.id === state.selectedId);
    if (!item) return;
    item.rotation = Number(e.target.value);
    const el = itemEls[item.id];
    if (el) positionElement(item, el);
    if (isTableType(item.type)) syncTable(item);
    render();
  });
  document.getElementById('ld-item-rotation').addEventListener('change', pushHistory);
  document.getElementById('ld-rotate-ccw').addEventListener('click', () => nudgeRotation(-15));
  document.getElementById('ld-rotate-cw').addEventListener('click', () => nudgeRotation(15));

  document.getElementById('ld-seats-minus').addEventListener('click', () => nudgeSeats(-1));
  document.getElementById('ld-seats-plus').addEventListener('click', () => nudgeSeats(1));

  document.getElementById('ld-item-lock').addEventListener('click', toggleLockSelected);
  document.getElementById('ld-layer-front').addEventListener('click', () => state.selectedId && bringToFront(state.selectedId));
  document.getElementById('ld-layer-back').addEventListener('click', () => state.selectedId && sendToBack(state.selectedId));

  document.getElementById('ld-measure').addEventListener('click', toggleMeasureMode);
  document.getElementById('ld-export-png').addEventListener('click', exportPNG);
  document.getElementById('ld-copy-list').addEventListener('click', copyInventoryList);
  document.getElementById('ld-order-layout').addEventListener('click', orderLayoutItems);

  document.getElementById('ld-btn-history').addEventListener('click', openHistoryModal);
  document.getElementById('ld-history-close').addEventListener('click', () => closeModal('ld-history-modal'));
  document.getElementById('ld-history-modal').addEventListener('click', (e) => { if (e.target.id === 'ld-history-modal') closeModal('ld-history-modal'); });

  document.getElementById('ld-layouts-close').addEventListener('click', () => closeModal('ld-layouts-modal'));
  document.getElementById('ld-layouts-modal').addEventListener('click', (e) => { if (e.target.id === 'ld-layouts-modal') closeModal('ld-layouts-modal'); });
  // So a guest who was just designing doesn't lose their place: log in on
  // the main site, then get dropped straight back into the designer
  // (their in-progress layout is already safe in this browser's local
  // autosave, and gets attached to the account the next time they Save).
  document.getElementById('ld-login-goto').addEventListener('click', () => {
    try { localStorage.setItem('ld_return_after_login', '1'); } catch { /* ignore */ }
  });
  document.getElementById('ld-login-close').addEventListener('click', () => closeModal('ld-login-modal'));
  document.getElementById('ld-login-dismiss').addEventListener('click', () => closeModal('ld-login-modal'));
  document.getElementById('ld-login-modal').addEventListener('click', (e) => { if (e.target.id === 'ld-login-modal') closeModal('ld-login-modal'); });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.measureMode) { toggleMeasureMode(); return; }
    if (isReadOnly) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) { e.preventDefault(); deleteSelected(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
    if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd' && state.selectedId) { e.preventDefault(); duplicateSelected(); }
  });

  window.addEventListener('beforeunload', (e) => {
    // Local autosave means nothing is truly "lost", but warn on any unsaved
    // change so a customer doesn't accidentally navigate away mid-thought.
    if (state.dirty && state.items.length) {
      e.preventDefault(); e.returnValue = '';
    }
  });
}

function resizeSelected(dim, value) {
  const item = state.items.find((i) => i.id === state.selectedId);
  if (!item || item.locked) return;
  const v = Math.max(0.5, Number(value) || item[dim]);
  item[dim] = v;
  if (isRoundType(item.type)) { item.w = v; item.h = v; }
  if (isTableType(item.type)) {
    const cap = seatCapacity(item);
    item.seats = Math.min(item.seats, cap.maxSeats);
    syncTable(item);
  }
  pushHistory();
  render();
}

function nudgeRotation(delta) {
  const item = state.items.find((i) => i.id === state.selectedId);
  if (!item || item.locked) return;
  item.rotation = ((item.rotation || 0) + delta + 360) % 360;
  if (isTableType(item.type)) syncTable(item);
  pushHistory();
  render();
}

function nudgeSeats(delta) {
  const item = state.items.find((i) => i.id === state.selectedId);
  if (!item || item.locked || !isTableType(item.type)) return;
  const cap = seatCapacity(item);
  item.seats = Math.min(Math.max(item.seats + delta, 0), cap.maxSeats);
  syncTable(item);
  pushHistory();
  render();
}

// ---------- Init ----------
function applyReadOnlyMode() {
  document.getElementById('ld').classList.add('ld-readonly');
  const banner = document.createElement('div');
  banner.className = 'ld-readonly-banner';
  banner.textContent = '👁 Viewing the customer\'s floor plan - read-only. Use it as a reference for setup on-site.';
  document.getElementById('ld').prepend(banner);

  document.getElementById('ld-palette').hidden = true;
  document.getElementById('ld-toggle-palette').hidden = true;
  ['ld-btn-save', 'ld-btn-new', 'ld-btn-history', 'ld-undo', 'ld-redo', 'ld-duplicate', 'ld-delete']
    .forEach((id) => { document.getElementById(id).disabled = true; });
  document.getElementById('ld-layout-name').disabled = true;
  document.getElementById('ld-save-state').textContent = 'Read-only';
  document.getElementById('ld-venue-w').disabled = true;
  document.getElementById('ld-venue-h').disabled = true;
  document.getElementById('ld-venue-label').disabled = true;
  const bookingSelect = document.getElementById('ld-booking-select');
  if (bookingSelect) bookingSelect.disabled = true;
  document.getElementById('ld-hint').textContent = 'Tap an item to see its size and seat count. This plan belongs to the customer and can\'t be edited here.';
}

async function init() {
  installCaptureGuards();
  if (isReadOnly) applyReadOnlyMode(); else renderPalette();
  wireEvents();

  // Fire-and-refresh: paint immediately with whatever we already know, then
  // quietly refresh the palette + selected-item hint once we hear back from
  // the server about which items are real rentable stock right now.
  loadInventoryAvailability().then(() => {
    if (!isReadOnly) renderPalette();
    renderPropsPanel();
  });

  const params = new URLSearchParams(window.location.search);
  const idParam = params.get('id');
  const bookingParam = params.get('booking');

  if (idParam && session.accessToken) {
    await loadLayoutById(idParam);
  } else if (isReadOnly) {
    toast('No layout id given.', 'error');
  } else {
    const draft = loadLocalDraft();
    if (draft && !params.get('new')) {
      state.layoutId = draft.layoutId || null;
      state.name = draft.name || 'Untitled layout';
      state.venue = draft.venue || state.venue;
      state.bookingId = draft.bookingId || null;
      state.items = draft.items || [];
      if (draft.items?.length) toast('Restored your last unsaved layout.', '');
    }
    if (bookingParam) state.bookingId = Number(bookingParam);
    render();
    fitToScreen();
    updateSaveState(state.layoutId ? 'Saved previously' : 'Not saved yet');
  }

  await loadBookingsDropdown();
  render();
}

document.addEventListener('DOMContentLoaded', init);
