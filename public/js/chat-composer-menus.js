// ── Chat: composer popovers (cascading model menu + voice settings) ──
//
// The in-box model chip opens a cascading menu: providers column → models
// column for the hovered/clicked provider → a thinking-effort flyout beside
// the hovered model. Clicking a model switches provider+model (keeping the
// current effort); clicking an effort in the flyout switches all three in
// one go. The speaker icon opens a small popover holding the voice picker +
// speech-speed slider (their <select>/<input> keep the same element ids the
// voice modals look up).
//
// Both popovers live OUTSIDE the innerHTML-rebuilt #composer-chips span, so
// the 10s status-bar re-render can't destroy an open menu. While the model
// menu is open, window._laxModelMenuOpen tells updateStatusBar to skip chip
// rebuilds entirely (this menu renders itself from _providersCache anyway).
//
// External deps (classic-script globals):
//   - esc                                  (shared.js)
//   - _providersCache, loadProviders, classifyModelTier, laxSwitchModel,
//     LAX_EFFORT_LEVELS, laxGetSavedEffort, updateStatusBar
//                                          (chat-status-bar.js)

window._laxModelMenuOpen = false;

function _mmEl() { return document.getElementById('model-menu'); }
function _vpEl() { return document.getElementById('voice-pop'); }

function closeModelMenu() {
  const menu = _mmEl();
  if (menu) { menu.style.display = 'none'; menu.innerHTML = ''; }
  window._laxModelMenuOpen = false;
  document.getElementById('model-chip')?.classList.remove('open');
}

function closeVoicePop() {
  const pop = _vpEl();
  if (pop) pop.style.display = 'none';
}

// The folder and branch chips' menu (chat-scope-chips.js) is a composer
// popover too. Guarded like the overflow: that file is a separate script.
function _closeScopeMenuIfPresent() {
  try { if (typeof closeScopeMenu === 'function') closeScopeMenu(); } catch {}
}

// The ⋯ overflow popover (chat-composer-overflow.js) anchors to the same corner
// of the composer as these two, so opening either must dismiss it. Guarded
// because that file loads after this one and may be absent in a trimmed shell.
function _closeComposerOverflowIfPresent() {
  try { if (typeof closeComposerOverflow === 'function') closeComposerOverflow(); } catch {}
}

function toggleModelMenu(ev) {
  if (ev) ev.stopPropagation();
  const menu = _mmEl();
  if (!menu) return;
  if (window._laxModelMenuOpen) { closeModelMenu(); return; }
  closeVoicePop();
  _closeScopeMenuIfPresent();
  _closeComposerOverflowIfPresent();
  window._laxModelMenuOpen = true;
  document.getElementById('model-chip')?.classList.add('open');
  _mmRender();
  menu.style.display = 'block';
  _mmPositionMenu();
  // Cold boot: the provider cache may still be warming — refresh and
  // re-render in place so the menu fills in without being reopened.
  if (!_providersCache?.providers?.length) {
    loadProviders().then(() => { if (window._laxModelMenuOpen) { _mmRender(); _mmPositionMenu(); } });
  }
}

function toggleVoicePop(ev) {
  if (ev) ev.stopPropagation();
  const pop = _vpEl();
  if (!pop) return;
  if (pop.style.display !== 'none') { closeVoicePop(); return; }
  closeModelMenu();
  _closeScopeMenuIfPresent();
  _closeComposerOverflowIfPresent();
  // Rebuild the popover body while it's still closed (updateStatusBar only
  // writes #voice-pop when hidden), so it opens with fresh voice/tier data.
  try { updateStatusBar(true); } catch {}
  pop.style.display = 'block';
}

// The menu is a single providers column. Hovering a provider pops a models
// flyout to its right; hovering a model pops a thinking-effort flyout further
// right. Flyouts are absolutely positioned siblings (not columns), so the
// providers column never re-renders on hover — nothing shifts under the
// cursor, so nothing bounces.
function _mmRender() {
  const menu = _mmEl();
  if (!menu) return;
  const data = _providersCache || {};
  const providers = data.providers || [];
  if (!providers.length) {
    menu.innerHTML = `<div class="mm-col"><div class="mm-head">Loading providers…</div></div>`;
    return;
  }
  const provRows = providers.map(p =>
    `<button class="mm-row${p.active ? ' active' : ''}" data-pid="${esc(p.id)}" role="menuitem" aria-haspopup="menu">
       ${esc(p.name)}<span class="mm-arrow">&#9654;</span></button>`).join('');

  menu.innerHTML = `<div class="mm-col mm-prov-col"><div class="mm-head">Provider</div>${provRows}</div>`;
  menu._openPid = null;

  for (const row of menu.querySelectorAll('.mm-row[data-pid]')) {
    const provider = providers.find(p => p.id === row.dataset.pid);
    const open = () => _mmShowModels(row, provider);
    row.addEventListener('mouseenter', open);
    row.addEventListener('click', open);
  }
}

// Remove the models flyout (and any effort flyout hanging off it).
function _mmHideModels() {
  const menu = _mmEl();
  if (!menu) return;
  menu.querySelectorAll('.mm-model-fly, .mm-effort').forEach(el => el.remove());
  menu._openPid = null;
}

function _mmShowModels(provRow, provider) {
  const menu = _mmEl();
  if (!menu || !provider) return;
  if (menu._openPid === provider.id) return;   // already showing this one
  _mmHideModels();
  menu._openPid = provider.id;

  // Highlight the provider whose models are open.
  menu.querySelectorAll('.mm-row[data-pid]').forEach(r =>
    r.classList.toggle('hl', r.dataset.pid === provider.id));

  const current = (_providersCache || {}).current || {};
  const models = Array.isArray(provider.models) ? provider.models : [];
  // The saved model can be one the provider no longer lists (the server hides
  // a retired id from the picker but keeps running the session on it). Show
  // it where the check mark would be, unpickable, so the chip and the menu
  // agree on what is running.
  const orphan = provider.active && current.model && !models.includes(current.model) ? current.model : '';
  const orphanRow = orphan
    ? `<div class="mm-row active" aria-disabled="true">${esc(orphan)}<span class="mm-tag">unavailable</span></div>`
    : '';
  const modelRows = models.length ? orphanRow + models.map(m => {
    const tier = classifyModelTier(m);
    const isCurrent = provider.active && m === current.model;
    const tag = isCurrent ? `<span class="mm-tag mm-check">&#10003;</span>`
      : tier !== 'strong' ? `<span class="mm-tag">${tier}</span>` : `<span class="mm-tag"></span>`;
    return `<button class="mm-row${isCurrent ? ' active' : ''}" data-model="${esc(m)}" role="menuitem" aria-haspopup="menu">${esc(m)}${tag}</button>`;
  }).join('') : `<div class="mm-head">No models</div>`;

  const fly = document.createElement('div');
  fly.className = 'mm-fly mm-model-fly';
  fly.setAttribute('role', 'menu');
  fly.innerHTML = `<div class="mm-head">Model &#183; hover for thinking</div>${modelRows}`;
  for (const row of fly.querySelectorAll('.mm-row[data-model]')) {
    row.addEventListener('mouseenter', () => _mmShowEffort(row, fly, provider.id, row.dataset.model));
    row.addEventListener('click', () => {
      closeModelMenu();
      laxSwitchModel(provider.id, row.dataset.model);
    });
  }
  // Scrolling the model list would leave the effort flyout over the wrong
  // row — just hide it while scrolling.
  fly.addEventListener('scroll', _mmHideEffort);
  menu.appendChild(fly);
  _mmPositionFly(fly, provRow, menu);
}

function _mmHideEffort() {
  _mmEl()?.querySelector('.mm-effort')?.remove();
}

// Align the menu's left edge with the model chip so it opens directly above
// the chip (the CSS default is left:0, which pins it to the composer's far
// left). Flyouts extend rightward from here where there is room.
function _mmPositionMenu() {
  composerPopAbove(_mmEl(), document.getElementById('model-chip'));
}

// Where a popover inside `container` can be seen, less a small margin: the
// window, cut by each ancestor that hides what overflows it (beside an open
// side panel the chat column ends before the window does).
const MM_VIEWPORT_MARGIN = 8;
function _composerPopRoom(container) {
  let left = 0, top = 0, right = window.innerWidth;
  for (let el = container; el && el !== document.body; el = el.parentElement) {
    if (getComputedStyle(el).overflow === 'visible') continue;
    const box = el.getBoundingClientRect();
    left = Math.max(left, box.left);
    top = Math.max(top, box.top);
    right = Math.min(right, box.right);
  }
  return { left: left + MM_VIEWPORT_MARGIN, top: top + MM_VIEWPORT_MARGIN, right: right - MM_VIEWPORT_MARGIN };
}

// Any composer popover over the chip that opened it (the model cascade, the
// folder and branch chips' menu), moved in from the edge it would cross. Its
// column already scrolls, and gets shorter when the space above the chip is.
function composerPopAbove(menu, chip) {
  if (!menu || !chip) return;
  const parent = menu.offsetParent || menu.parentElement;
  if (!parent) return;
  const pRect = parent.getBoundingClientRect();
  const cRect = chip.getBoundingClientRect();
  const room = _composerPopRoom(parent);
  const left = Math.min(Math.max(pRect.left, cRect.left), room.right - menu.offsetWidth);
  menu.style.left = `${Math.max(room.left, left) - pRect.left}px`;
  // Sit the menu's bottom just above the chip (the CSS default anchors it to
  // the top of a tall container, floating it too high).
  menu.style.bottom = `${pRect.bottom - cRect.top + 8}px`;
  const col = menu.querySelector('.mm-col');
  if (!col) return;
  col.style.maxHeight = '';
  const over = menu.offsetHeight - (cRect.top - 8 - room.top);
  if (over > 0) col.style.maxHeight = `${col.offsetHeight - over}px`;
}

function _mmShowEffort(row, modelFly, pid, model) {
  const menu = _mmEl();
  if (!menu) return;
  _mmHideEffort();
  const saved = laxGetSavedEffort();
  const fly = document.createElement('div');
  fly.className = 'mm-fly mm-effort';
  fly.setAttribute('role', 'menu');
  fly.innerHTML = `<div class="mm-head">Thinking</div>` + LAX_EFFORT_LEVELS.map(([v, label]) =>
    `<button class="mm-row${v === saved ? ' active' : ''}" data-effort="${v}" role="menuitem">${label}</button>`).join('');
  for (const opt of fly.querySelectorAll('.mm-row[data-effort]')) {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      closeModelMenu();
      laxSwitchModel(pid, model, opt.dataset.effort);
    });
  }
  menu.appendChild(fly);
  _mmPositionFly(fly, row, modelFly);
}

// Hold `fly` to `width` px, or give it back its own width (null). A held list
// wraps its names, which the stylesheet keeps on one line, so a long one is
// still read whole; the tag at the row's end keeps its size.
function _mmHoldWidth(fly, width) {
  const held = width !== null;
  fly.style.width = held ? `${width}px` : '';
  fly.style.minWidth = held ? '0' : '';
  fly.style.overflowWrap = held ? 'anywhere' : '';
  for (const row of fly.querySelectorAll('.mm-row')) row.style.whiteSpace = held ? 'normal' : '';
  for (const tag of fly.querySelectorAll('.mm-tag')) tag.style.flexShrink = held ? '0' : '';
}

// Place `fly` beside `parentPanel`, its top aligned with `anchorRow`. It opens
// to the panel's right, or to its left when the right has no room; with room on
// neither side it takes the roomier one and is held to the width there. It
// never lies over the panel, whose rows would be out of reach under it (and a
// click meant for one would land on the flyout), beyond a few px of overlap
// that leave the pointer no dead gap to cross.
//
// Beside a model list that opened to the menu's left, the thinking flyout tries
// the left first. Where only the other side has room it lies over part of the
// providers column: it is narrower than the column, so each provider still
// shows beside it, and hovering another one takes it away.
//
// Its bottom never passes the menu's bottom (the menu sits just above the
// composer), so a flyout taller than the providers column grows UP into the
// open space above; it stops 8px below the top of what can be seen and scrolls
// if even that is too short. Clamping the top inside the menu instead pinned a
// tall model list to the menu's top, hanging it over the composer and past the
// bottom of the window.
const MM_FLY_OVERLAP = 4;
function _mmPositionFly(fly, anchorRow, parentPanel) {
  const menu = _mmEl();
  if (!menu) return;
  fly._mmBeside = [anchorRow, parentPanel];
  const room = _composerPopRoom(menu.offsetParent || menu.parentElement);
  const menuRect = menu.getBoundingClientRect();
  const rowRect = anchorRow.getBoundingClientRect();
  const panelRect = parentPanel.getBoundingClientRect();
  const right = { edge: panelRect.right - MM_FLY_OVERLAP };
  right.room = room.right - right.edge;
  const left = { edge: panelRect.left + MM_FLY_OVERLAP };
  left.room = left.edge - room.left;
  const sides = panelRect.left < menuRect.left ? [left, right] : [right, left];
  const roomier = left.room > right.room ? left : right;
  _mmHoldWidth(fly, null);
  // Twice: a heading that wrapped where the flyout first stood can unwrap, and
  // widen it, where it is put.
  for (let pass = 0; pass < 2; pass++) {
    const natural = fly.offsetWidth;
    const side = sides.find(s => natural <= s.room) || roomier;
    const width = Math.max(0, Math.min(natural, side.room));
    fly.style.left = `${(side === right ? right.edge : left.edge - width) - menuRect.left}px`;
    if (pass === 1 && width < natural) _mmHoldWidth(fly, width);
  }
  const minTop = room.top - menuRect.top;   // the top of what can be seen, menu-relative
  const height = menuRect.height - minTop;
  fly.style.maxHeight = '';
  if (fly.offsetHeight > height) fly.style.maxHeight = `${height}px`;
  const top = Math.min(rowRect.top - menuRect.top, menuRect.height - fly.offsetHeight);
  fly.style.top = `${Math.max(minTop, top)}px`;
}

// A resized window moves the chip and the edges: place the open panels again,
// parents first (document order).
window.addEventListener('resize', () => {
  if (!window._laxModelMenuOpen) return;
  _mmPositionMenu();
  for (const fly of _mmEl().querySelectorAll('.mm-fly')) _mmPositionFly(fly, ...fly._mmBeside);
});

// Outside click / Escape closes whichever composer popover is open — ALL of
// them: the model cascade, the voice popover, the folder and branch chips'
// menu, and the ⋯ overflow. This pair is
// the one dismiss path for the composer; a popover that brings its own document
// listeners is how the behaviours drift apart (one honours Escape, another
// doesn't; two of the three close on outside click). The chip and the speaker
// button stop propagation themselves, so any click landing here that isn't
// inside a popover means "dismiss".
document.addEventListener('click', (e) => {
  if (window._laxModelMenuOpen && !_mmEl()?.contains(e.target)) closeModelMenu();
  const pop = _vpEl();
  if (pop && pop.style.display !== 'none' && !pop.contains(e.target)) closeVoicePop();
  const scope = document.getElementById('scope-menu');
  if (scope && scope.style.display !== 'none' && !scope.contains(e.target)) _closeScopeMenuIfPresent();
  const overflow = document.getElementById('composer-overflow');
  if (overflow?.classList.contains('open') && !overflow.contains(e.target)) {
    _closeComposerOverflowIfPresent();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { closeModelMenu(); closeVoicePop(); _closeScopeMenuIfPresent(); _closeComposerOverflowIfPresent(); }
});
