// ── Chat: each chat's own permission setting ──
//
// How much the agent may do without asking in the chat on screen: one of the
// five profiles in place of the app's setting, or plan mode
// (src/routes/settings/chat-profile.ts, which owns every word said here about
// what a setting asks). A chat with none of its own follows the app's. The chip
// beside the model chip shows which, and opens the menu that changes it; a
// change made on the phone or in another tab arrives as settings_changed.
//
// The server says when a choice needs the user's yes first, and its words.
//
// External deps: apiFetch (shared-api.js); esc (shared-escape.js); laxChatId
// (chat-model-pin.js); updateStatusBar (chat-status-bar.js); closeScopeMenu
// (chat-scope-chips.js, whose popover the menu is shown in); composerPopAbove,
// closeModelMenu, closeVoicePop (chat-composer-menus.js).

const PERMISSION_START_OVER = 'startOver';
const PERMISSION_TTL_MS = 30000;
const PERMISSION_URL = '/api/autonomy/chat-profile';
const PERMISSION_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z"/></svg>';

// Per chat: { view, askedAt, asking, again }.
const _permissions = {};

/** Ask the server what this chat is under. One that arrives while asking is asked again after. */
function refreshPermission(sessionId) {
  const entry = _permissions[sessionId] || (_permissions[sessionId] = { view: null, askedAt: 0, asking: false, again: false });
  if (entry.asking) { entry.again = true; return; }
  entry.asking = true;
  entry.askedAt = Date.now();
  apiFetch(PERMISSION_URL + '?session=' + encodeURIComponent(sessionId)).then(async (res) => {
    if (res && res.ok) showPermission(sessionId, await res.json());
  }).catch(() => {
    // No answer: the chip keeps what it shows, and asks again later.
  }).finally(() => {
    entry.asking = false;
    if (entry.again) { entry.again = false; refreshPermission(sessionId); }
  });
}

function showPermission(sessionId, view) {
  const entry = _permissions[sessionId] || (_permissions[sessionId] = { view: null, askedAt: Date.now(), asking: false, again: false });
  const changed = JSON.stringify(entry.view) !== JSON.stringify(view);
  entry.view = view;
  if (changed && sessionId === laxChatId()) updateStatusBar(true);
}

/** A chat's setting changed, or (with no chat named) the app's, which every chat is shown beside. */
function laxOnPermissionChanged(change) {
  const shown = laxChatId();
  if (!change) Object.values(_permissions).forEach(entry => { entry.askedAt = 0; });
  else if (_permissions[change.sessionId]) _permissions[change.sessionId].askedAt = 0;
  if (shown && (!change || change.sessionId === shown)) refreshPermission(shown);
}

/** The setting by name, as the chip and its tooltip say it. */
function permissionState(view) {
  if (view.plan) return { name: 'Plan', kind: 'stricter' };
  return { name: view.effective, kind: view.compared };
}

/** The chip for the chat on screen; '' with none open, or for one with no setting of its own. */
function laxPermissionChipHtml() {
  const sessionId = laxChatId();
  if (!sessionId) return '';
  const entry = _permissions[sessionId];
  if (!entry || (!entry.asking && Date.now() - entry.askedAt > PERMISSION_TTL_MS)) refreshPermission(sessionId);
  const view = entry && entry.view;
  if (!view || !view.applies) return '';
  const { name, kind } = permissionState(view);
  const differs = kind !== 'same';
  const title = `Permissions in this chat: ${name}` + (differs ? ` (${kind} ${kind === 'different' ? 'from' : 'than'} your settings: ${view.app})` : ', the same as your settings') + '. Click to change.';
  return `<button id="permission-chip" type="button" class="perm-chip${differs ? ' ' + kind : ''}" onclick="togglePermissionMenu(event)" aria-haspopup="menu" aria-label="${esc(title)}" title="${esc(title)}">${PERMISSION_ICON}${differs ? `<span>${esc(name)}</span>` : ''}</button>`;
}

function permissionMenuHtml(view) {
  // While the saved settings can't be read, only plan mode and starting them over can be picked.
  const row = (id, name, what, on) => `<button class="mm-row${on ? ' active' : ''}" data-id="${esc(id)}"${view.unreadable && id !== 'Plan' ? ' disabled' : ''} role="menuitemradio" aria-checked="${on}"><span>${esc(name)}<span class="pm-what">${esc(what)}</span></span>${on ? '<span class="mm-tag mm-check">&#10003;</span>' : ''}</button>`;
  return `<div class="mm-col perm-menu"><div class="mm-head">Permissions in this chat</div>`
    + (view.note ? `<div class="pm-note">${esc(view.note)}</div>` : '')
    + (view.unreadable ? `<button class="mm-row" data-id="${PERMISSION_START_OVER}" role="menuitem"><span>Start over<span class="pm-what">every chat follows your settings again</span></span></button>` : '')
    + row('', `Same as your settings (${view.app})`, 'follows Settings → Security', !view.plan && !view.choice)
    + view.options.map(o => row(o.id, o.id, o.summary, o.id === 'Plan' ? view.plan : !view.plan && view.choice === o.id)).join('')
    + `</div>`;
}

function togglePermissionMenu(ev) {
  if (ev) ev.stopPropagation();
  const menu = document.getElementById('scope-menu');
  const sessionId = laxChatId();
  const entry = _permissions[sessionId];
  if (!menu || !entry || !entry.view) return;
  const wasOpen = menu.style.display !== 'none' && !!menu.querySelector('.perm-menu');
  closeScopeMenu();
  if (wasOpen) return;
  closeModelMenu();
  closeVoicePop();
  menu.innerHTML = permissionMenuHtml(entry.view);
  for (const row of menu.querySelectorAll('.mm-row')) {
    row.addEventListener('click', (e) => { e.stopPropagation(); closeScopeMenu(); pickPermission(sessionId, row.dataset.id); });
  }
  menu.style.display = 'block';
  composerPopAbove(menu, document.getElementById('permission-chip'));
}

/** `id`: a setting, 'Plan', 'startOver', or '' to follow the app's. */
async function pickPermission(sessionId, id) {
  const body = id === 'Plan' ? { sessionId, plan: true } : id === PERMISSION_START_OVER ? { sessionId, startOver: true } : { sessionId, profile: id || null };
  try {
    let answer = await postPermission(body);
    // Asked again when what it was about changed while the question was up.
    while (answer.status === 409 && answer.data.confirm) {
      const { title, words, token } = answer.data.confirm;
      if (!window.confirm(`${title}\n\n${words}`)) return;
      answer = await postPermission({ ...body, confirmed: token });
    }
    if (answer.status !== 200) throw new Error(answer.data.error || `HTTP ${answer.status}`);
    showPermission(sessionId, answer.data);
  } catch (e) {
    window.alert(`The chat's permissions were not changed: ${e.message}`);
  }
}

async function postPermission(body) {
  const res = await apiFetch(PERMISSION_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
