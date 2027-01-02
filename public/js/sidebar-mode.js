// ── App Shell: the sidebar's Chat / Code toggle ──
// A session is a chat or a code session (src/session/mode.ts), fixed when it
// is created. The toggle picks which side the sidebar shows: the chat side is
// the user's personal agents (each opening its standing chat, personal-agents.js)
// and rooms, then their own chats, projects and bridges; the code side lists
// code sessions grouped by the project folder each works in, plus the App
// IDE's sessions under Apps. The Agents hub is the bottom bar's Agents button.
// Which side shows is a per-machine convenience, remembered in localStorage.
// Reads app-state.js's `chats` / `projects` / `activeChat`; loads after it.

const SIDEBAR_MODE_KEY = 'lax_sidebar_mode';
const SIDEBAR_MODES = ['chat', 'code'];
/** A known side, or the chat side. */
function sidebarModeOf(mode) {
  return SIDEBAR_MODES.includes(mode) ? mode : 'chat';
}
let sidebarMode = (() => {
  try { return sidebarModeOf(localStorage.getItem(SIDEBAR_MODE_KEY)); } catch { return 'chat'; }
})();
try { window.sidebarMode = sidebarMode; } catch {}

/** A chat object's mode: the server's `mode`, or an App IDE id. */
function chatModeOf(c) {
  return c && (c.mode === 'code' || (typeof c.id === 'string' && c.id.startsWith('ide-'))) ? 'code' : 'chat';
}

/** Does the side now showing list this chat? */
function inSidebarMode(c) {
  return chatModeOf(c) === sidebarMode;
}

function setSidebarMode(mode) {
  sidebarMode = sidebarModeOf(mode);
  try { window.sidebarMode = sidebarMode; localStorage.setItem(SIDEBAR_MODE_KEY, sidebarMode); } catch {}
  renderSidebarModeToggle();
  renderSidebar();
}

/** A click on the toggle: the side changes, and from the Agents hub
 *  (public/js/agents/hub.js) or the Projects page it goes back to the chat page. */
function pickSidebarMode(mode) {
  setSidebarMode(mode);
  if (typeof navigate === 'function' && typeof currentRoute === 'function' && ['agents', 'projects'].includes(currentRoute().split('/')[0])) navigate('chat');
}

/** The sections each side shows: the rest are hidden while it shows. */
const SIDEBAR_SECTIONS_BY_MODE = {
  chat: ['pinned-section', 'agents-section', 'rooms-section', 'projects-section', 'mobile-section', 'chats-header'],
  code: [],
};

/** The toggle's state, the New row's label, and which side's sections show. */
function renderSidebarModeToggle() {
  for (const m of SIDEBAR_MODES) {
    const btn = document.getElementById(`sidebar-mode-${m}`);
    if (!btn) continue;
    btn.classList.toggle('active', sidebarMode === m);
    btn.setAttribute('aria-pressed', String(sidebarMode === m));
  }
  const label = document.getElementById('new-chat-label');
  if (label) label.textContent = sidebarMode === 'code' ? 'New code session' : 'New chat';
  // Pinned apps, the agents and rooms, chat projects, the messaging bridges and
  // the Conversations heading belong to the chat side; the code side's groups
  // carry their own headings.
  const shown = SIDEBAR_SECTIONS_BY_MODE[sidebarMode];
  for (const id of Object.values(SIDEBAR_SECTIONS_BY_MODE).flat()) {
    const el = document.getElementById(id);
    if (el) el.classList.toggle('hidden-by-sidebar-mode', !shown.includes(id));
  }
}

/** The bottom bar's Agents button, its light seen from any side or page: a
 *  pulse while an agent works, and, blinking in the attention colour, how many
 *  of their drafts wait for the user (personal-agents.js). */
function paintAgentsButton(working, waiting) {
  const badge = document.getElementById('agents-nav-badge');
  if (!badge) return;
  badge.classList.toggle('working', !!working);
  badge.textContent = waiting > 0 ? (waiting > 99 ? '99+' : String(waiting)) : '';
  badge.classList.toggle('waiting', waiting > 0);
  const btn = document.getElementById('agents-nav-btn');
  if (btn) btn.title = waiting > 0 ? 'Agents: ' + waiting + ' waiting for you' : working ? 'Agents: one is working' : 'Agents';
}

/** The New row: a chat, or on the code side a session in a folder you pick. */
function newFromSidebar() {
  if (sidebarMode === 'code') showCodeFolderChooser();
  else newChat();
}

/** A new code session, in a project folder's when one is given. */
function newCodeSession(projectId) {
  newChat(projectId, 'code');
}

/** Which folder a new code session works in: one of yours, a new one, or none. */
function showCodeFolderChooser() {
  document.querySelectorAll('.move-menu').forEach(m => m.remove());
  const anchor = document.getElementById('new-chat-btn');
  if (!anchor) { newCodeSession(); return; }
  const menu = document.createElement('div');
  menu.className = 'move-menu code-folder-chooser';
  const rows = (codeFolders || []).map(f =>
    `<div class="move-menu-item" onclick="newCodeSession('${esc(f.id)}')">&#128193; ${esc(f.name)}</div>`);
  rows.push('<div class="move-menu-item" onclick="newCodeSessionInPickedFolder()">+ Choose a folder…</div>');
  rows.push('<div class="move-menu-item" onclick="newCodeSession()">No folder</div>');
  menu.innerHTML = rows.join('');
  // On the page, under the button: the sidebar header clips what overflows it.
  const at = anchor.getBoundingClientRect();
  menu.style.left = `${at.left}px`;
  menu.style.top = `${at.bottom + 4}px`;
  menu.style.width = `${Math.max(at.width, 220)}px`;
  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener('click', function h() { menu.remove(); document.removeEventListener('click', h); }), 10);
}

async function newCodeSessionInPickedFolder() {
  const folder = await addProjectFolder();
  if (folder) newCodeSession(folder.id);
}

function codeSessionRow(c) {
  const active = activeChat && activeChat.id === c.id;
  const pulse = typeof isChatActive === 'function' && isChatActive(c.id) ? ' active-pulse' : '';
  return `
    <div class="chat-item ${active ? 'active' : ''}" onclick="selectChat('${c.id}')" role="option" aria-selected="${active}">
      <span class="chat-dot${pulse}"></span>
      <span class="chat-title" title="${esc(codeSessionTitle(c))}">${c.id.startsWith('ide-') ? esc(codeSessionTitle(c)) : chatTitleHtml(c)}</span>
      ${sidebarMoreButton(`openCodeSessionMenu('${c.id}',event)`, 'this session')}
    </div>`;
}

/** An App IDE session (ide-<appId>) is listed under Apps by its app's name:
 *  its stored title is only its first message ("change app to dark mode", or
 *  the IDE's own instruction block), which there reads as a stray chat. */
function codeSessionTitle(c) {
  return c.id.startsWith('ide-') ? c.id.slice(4) : chatTitleSettled(c);
}

/** A group of sessions under its heading. One with a `folderId` (a project
 *  folder's, or Apps') folds shut from its heading; `menu` is the call its ⋯
 *  opens (sidebar-menus.js); `addAction` gives it a +. */
function codeGroup(title, rows, addAction, folderId, menu) {
  const add = addAction ? `<button class="add-btn" onclick="${addAction};event.stopPropagation()" title="New session in ${esc(title)}" aria-label="New session in ${esc(title)}">+</button>` : '';
  const more = menu ? sidebarMoreButton(menu, title) : '';
  const folded = folderId && isCodeFolderFolded(folderId);
  const fold = folderId ? ` collapsible-header${folded ? ' collapsed' : ''}" onclick="toggleCodeFolder('${folderId}')" onkeydown="if(event.target===this&&(event.key==='Enter'||event.key===' ')){event.preventDefault();toggleCodeFolder('${folderId}')}" role="button" tabindex="0" aria-expanded="${!folded}` : '';
  const chevron = folderId ? '<span class="section-chevron">&#9662;</span>' : '';
  const body = folded ? '' : (rows.join('') || '<div class="code-group-empty">No sessions yet</div>');
  return `
    <div class="code-group">
      <div class="section-header code-group-header${fold}"><span class="code-group-name">${chevron}${esc(title)}</span><span class="code-group-actions">${more}${add}</span></div>
      ${body}
    </div>`;
}

/** `nested.top` with each chat started from another listed chat (a build's
 *  lead, a chat a session_start began) taken out and kept under that chat, on
 *  top of whatever nesting `nested` already has. Shared with the chat side (app-sidebar-render.js). */
function nestUnderStarter(nested) {
  const listed = new Set(nested.top.map(c => c.id));
  const top = [];
  const under = Object.assign({}, nested.under);
  for (const c of nested.top) {
    if (c.startedFrom && c.startedFrom !== c.id && listed.has(c.startedFrom)) (under[c.startedFrom] = (under[c.startedFrom] || []).slice()).push(c);
    else top.push(c);
  }
  return { top, under };
}

/** Rows for one group, its `list` in the user's order (sidebar-order.js), each
 *  session started from another in the group (a build's lead) listed under it
 *  (nestUnderStarter). */
function codeRows(list, sessions) {
  const n = nestUnderStarter({ top: sessions, under: {} });
  // A pinned one in no folder is listed under Pinned alone (sidebar-pins.js).
  const listed = (s) => list !== 'no-folder' || !isChatPinned(s.id);
  const rows = inSidebarOrder(list, n.top.filter(listed)).map(c => sidebarOrderRow(c.id, [codeSessionRow(c), ...(n.under[c.id] || []).filter(listed).map(s => codeSessionRow(s).replace('class="chat-item ', 'class="chat-item collab-sub '))].join('')));
  return rows.length ? [sidebarOrderList(list, rows.join(''))] : [];
}

/** The code sessions in no folder of yours, and of no app. */
function unfiledCodeSessions() {
  return chats.filter(c => chatModeOf(c) === 'code' && !c.archived && !c.id.startsWith('ide-') && !(codeFolders || []).some(p => p.id === c.projectId));
}

/** The code side: what is pinned, your project folders (each with its sessions),
 *  the apps the agent built, then sessions with no folder. */
function renderCodeSidebar(el, pinned = '') {
  const code = chats.filter(c => chatModeOf(c) === 'code' && !c.archived);
  const folders = codeFolders || [];
  const html = [pinned, `<div class="section-header code-folders-header"><span>Project folders</span><button class="add-btn" onclick="addProjectFolder();event.stopPropagation()" title="Add a project folder" aria-label="Add a project folder">+</button></div>`];
  if (!folders.length) html.push('<div class="code-group-empty">Add a folder to start coding in it.</div>');
  const folderGroups = inSidebarOrder('code-folders', folders).map(p => {
    const rows = codeRows(`in:${p.id}`, code.filter(c => c.projectId === p.id && !c.id.startsWith('ide-')));
    return sidebarOrderRow(p.id, codeGroup(p.name, rows, `newCodeSession('${p.id}')`, p.id, `openCodeFolderMenu('${p.id}',event)`));
  });
  html.push(sidebarOrderList('code-folders', folderGroups.join('')));
  // Apps is not a folder: it is there while an app has a code session, and
  // its ⋯ hides it until the next Edit on an app (openAppCodeSession).
  const apps = code.filter(c => c.id.startsWith('ide-'));
  if (apps.length && !isAppsGroupHidden()) html.push(codeGroup('Apps', codeRows('apps', apps), '', APPS_GROUP_ID, 'openAppsGroupMenu(event)'));
  const loose = codeRows('no-folder', unfiledCodeSessions());
  if (loose.length) html.push(codeGroup('No folder', loose, '', '', hasSidebarOrder('no-folder') ? 'openNoFolderMenu(event)' : ''));
  el.innerHTML = html.join('');
}

/**
 * Edit on an app: open its code session (`ide-<appId>`, the App IDE's own, so
 * the history carries on) in the main chat, on the code side, with the right
 * panel on Preview. The server anchors the session at the app's folder from
 * its id (src/session/ide-work-root.ts).
 */
function openAppCodeSession(appId, name) {
  const id = `ide-${appId}`;
  if (typeof clearDeleted === 'function') clearDeleted(id);
  if (!chats.some(c => c.id === id)) {
    chats.unshift({ id, title: name || appId, mode: 'code', messages: [], createdAt: Date.now(), updatedAt: Date.now(), _needsHydrate: true, _partial: true });
  }
  showAppsGroup();
  if (sidebarMode !== 'code') setSidebarMode('code');
  selectChat(id);
  if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen && typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
  if (typeof switchSidePanelTab === 'function') switchSidePanelTab('preview');
}

// "Open in Code" on an app build's result (chat-agent-feeds-render.js
// resultLinkHtml), on its Agents card or inbox item. Captured, so the card's
// or row's own click does not also run.
document.addEventListener('click', (e) => {
  const btn = e.target.closest && e.target.closest('[data-open-code]');
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  openAppCodeSession(btn.getAttribute('data-open-code'));
}, true);

/** Add a folder code sessions work in (POST /api/projects, codeFolder). The
 *  desktop app opens the system folder picker; window.prompt does nothing
 *  there (Electron has no prompt()), which is why this button did nothing.
 *  Returns the folder's project, or null. */
async function addProjectFolder() {
  const folder = window.desktop?.selectFolder
    ? await window.desktop.selectFolder({ title: 'Choose a project folder' })
    : (window.prompt('Path of the project folder (for example C:\\Users\\you\\my-app):') || '').trim();
  if (!folder) return null;
  try {
    const r = await fetch(`${API}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ codeFolder: true, workspace: folder }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    if (typeof syncProjectsFromServer === 'function') await syncProjectsFromServer();
    return body;
  } catch (e) {
    alert(`Couldn't add that folder: ${e.message}`);
    return null;
  }
}

// The toggle reflects the side remembered from last time; the DOM is parsed
// (app shell scripts load at the end of <body>).
renderSidebarModeToggle();
