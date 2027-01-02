// ── App Shell: the sidebar's lists in the user's own order ──
// Drag a project, a code folder or a chat up or down (or press Alt+↑ / Alt+↓
// with its ⋯ focused) and it stays where it was put (drag-order.js). A chat
// moves among the chats it is listed with: one under a project or folder never
// leaves it this way; Move to project… does that.
//
// A list nobody ordered keeps its usual order, the latest first. Once it is
// ordered, a row new to it goes on top and the rest stay put, whichever was
// used last. The order is kept on the desktop (/api/sidebar/order,
// src/session/sidebar-order.ts), with a copy here for the first paint.
//
// A drag sends the move itself beside the list as it then looks here, so one made
// on the phone or in another window meanwhile is kept too.
//
// The lists: projects, code-folders, chats, pinned-chats, no-folder, apps, and
// in:<project id> for the chats of one project or folder.
//
// Loads before the sidebar's renderers; app.js calls startSidebarOrder.
// External deps: esc (shared-escape.js); apiFetch, apiJson (shared-api.js);
// laxDragOrder (drag-order.js); renderSidebar (app-sidebar-render.js).

const SIDEBAR_ORDER_KEY = 'lax_sidebar_order';
let sidebarOrderLists = (() => {
  try { return JSON.parse(localStorage.getItem(SIDEBAR_ORDER_KEY) || '{}') || {}; } catch { return {}; }
})();
// Every row of each list as last drawn, the ones a list keeps behind More too.
const sidebarOrderDrawn = {};

function hasSidebarOrder(list) {
  return Array.isArray(sidebarOrderLists[list]);
}

/** `items` of a list (each with an id) in the user's order, or as given when they set none. */
function inSidebarOrder(list, items) {
  const order = new Map((sidebarOrderLists[list] || []).map((id, i) => [id, i]));
  const sorted = order.size
    ? [...items.filter(x => !order.has(x.id)), ...items.filter(x => order.has(x.id)).sort((a, b) => order.get(a.id) - order.get(b.id))]
    : items;
  sidebarOrderDrawn[list] = sorted.map(x => x.id);
  return sorted;
}

/** A list whose rows can be moved, and one of its rows. */
function sidebarOrderList(list, rowsHtml) {
  return `<div data-order-list="${esc(list)}">${rowsHtml}</div>`;
}
function sidebarOrderRow(id, html) {
  return `<div class="order-row" draggable="true" data-order-id="${esc(id)}">${html}</div>`;
}

/** The lists are not redrawn under a row of theirs being dragged; they are once it is dropped. */
function sidebarHeldForDrag() {
  return laxDragOrder.holds('.order-row');
}

function applySidebarOrder(lists) {
  sidebarOrderLists = lists && typeof lists === 'object' ? lists : {};
  try { localStorage.setItem(SIDEBAR_ORDER_KEY, JSON.stringify(sidebarOrderLists)); } catch {}
  renderSidebar();
}

/** Save a list's order; `move`, the one row that was moved and the row it now follows. */
async function saveSidebarOrder(list, ids, move) {
  const before = sidebarOrderLists;
  const next = { ...before };
  if (ids.length) next[list] = ids; else delete next[list];
  applySidebarOrder(next);
  try {
    const r = await apiFetch('/api/sidebar/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(move ? { list, ids, move } : { list, ids }) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  } catch (e) {
    // Put back, unless the desktop has said since how the lists are.
    if (sidebarOrderLists === next) applySidebarOrder(before);
    alert('Couldn\'t save the new order: ' + (e?.message || e));
  }
}

/** Back to the latest first. */
function sortSidebarByLatest(list) {
  return saveSidebarOrder(list, []);
}

/** The ⋯ menu item that does, for a list in the user's order. */
function sortByLatestItem(list, label) {
  return hasSidebarOrder(list) ? [[label || 'Sort chats by latest', () => sortSidebarByLatest(list)]] : [];
}

/** The same beside the heading of a list that has no menu. */
function sortByLatestButton(list) {
  return `<button class="chat-order-reset" onclick="sortSidebarByLatest('${list}')" title="Show the latest first again">Sort by latest</button>`;
}

function sidebarRowMoved(rows, row, listEl, changed) {
  const list = listEl.dataset.orderList;
  if (!changed) { renderSidebar(); return; }
  const shown = rows.map(el => el.dataset.orderId);
  const focused = row.contains(document.activeElement);
  const id = row.dataset.orderId;
  saveSidebarOrder(list, [...shown, ...(sidebarOrderDrawn[list] || []).filter(x => !shown.includes(x))], { id, after: shown[shown.indexOf(id) - 1] || null });
  // Redrawn: the focus goes back to the row, so the next Alt+arrow moves it on.
  if (!focused) return;
  const now = [...document.querySelectorAll('[data-order-list]')].find(el => el.dataset.orderList === list);
  const again = now && [...now.children].find(el => el.dataset.orderId === row.dataset.orderId);
  const button = again && again.querySelector('.sidebar-more-btn');
  if (button) button.focus();
}

/** Once, when the app starts: the lists become movable, and the saved order and pins are read. */
function startSidebarOrder() {
  for (const id of ['project-list', 'chat-list']) laxDragOrder.wire(document.getElementById(id), '.order-row', false, sidebarRowMoved);
  return apiJson('/api/sidebar/order').then(d => { if (d && d.order) applySidebarOrder(d.order); return d && takeSavedPins(d.pins); }).catch(() => { /* the copy here stands */ });
}
