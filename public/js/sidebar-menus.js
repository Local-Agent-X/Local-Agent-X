// ── App Shell: the sidebar's ⋯ menus, and the Code side's folder fold ──
// Every row in the sidebar (a chat, a project, a code session, a project
// folder) has one ⋯ that opens its actions in a menu, instead of a strip of
// hover icons. The actions are the sidebar's own (app-sidebar-actions.js,
// chat.js, app-sidebar-project-files.js); this file only offers them.
// A Code-side folder's heading also folds its sessions shut, remembered per
// machine in localStorage. Loads after sidebar-mode.js and before the
// sidebar renders (app-sidebar-render.js, sidebar-mode.js call in here).

const CODE_FOLDERS_FOLDED_KEY = 'lax_code_folders_folded';
let codeFoldersFolded = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(CODE_FOLDERS_FOLDED_KEY) || '[]')); } catch { return new Set(); }
})();

function isCodeFolderFolded(id) {
  return codeFoldersFolded.has(id);
}

function toggleCodeFolder(id) {
  if (codeFoldersFolded.has(id)) codeFoldersFolded.delete(id);
  else codeFoldersFolded.add(id);
  try { localStorage.setItem(CODE_FOLDERS_FOLDED_KEY, JSON.stringify([...codeFoldersFolded])); } catch {}
  renderSidebar();
}

/** The ⋯ button a row's menu opens from. `opens` is the call that opens it, run
 *  as script: constant text that reads the row's id from its data attribute,
 *  never text with an id or a name written into it. */
function sidebarMoreButton(opens, label) {
  return `<button class="sidebar-more-btn" onclick="${opens}" title="More" aria-label="More for ${esc(label)}" aria-haspopup="menu">&middot;&middot;&middot;</button>`;
}

// The ⋯ the open menu belongs to: a follow-on menu (Move to project…) opens there too.
let sidebarMenuAnchor = null;

/** One menu at a time, on the page beside its ⋯ (the sidebar clips what
 *  overflows it). `items` are [label, action, kind] rows; null is a divider.
 *  An action is a function given the click, or null for an item that only closes.
 *  An item closes the menu before its action runs, since most actions stop
 *  the click from reaching the page's close-on-click. */
function openSidebarMenu(e, items) {
  e.stopPropagation();
  const anchor = (e.target.closest && e.target.closest('.sidebar-more-btn')) || sidebarMenuAnchor;
  closeSidebarMenu();
  if (!anchor) return;
  sidebarMenuAnchor = anchor;
  anchor.classList.add('menu-open');
  const menu = document.createElement('div');
  menu.className = 'move-menu sidebar-menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = items.map(it => it
    ? `<div class="move-menu-item${it[2] ? ' ' + it[2] : ''}" role="menuitem">${esc(it[0])}</div>`
    : '<div class="move-menu-divider"></div>').join('');
  const actions = items.filter(Boolean).map(it => it[1]);
  menu.querySelectorAll('.move-menu-item').forEach((el, i) => el.addEventListener('click', ev => {
    closeSidebarMenu();
    if (actions[i]) actions[i](ev);
  }));
  document.body.appendChild(menu);
  // Past the sidebar's edge, so it covers none of the row's other buttons.
  const at = anchor.getBoundingClientRect();
  const edge = Math.max(at.right, anchor.closest('#sidebar')?.getBoundingClientRect().right || 0);
  menu.style.left = `${Math.max(8, Math.min(edge + 6, window.innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(at.top, window.innerHeight - menu.offsetHeight - 8))}px`;
  setTimeout(() => document.addEventListener('click', function h(ev) {
    if (!menu.isConnected) { document.removeEventListener('click', h); return; }
    if (menu.contains(ev.target)) return;
    document.removeEventListener('click', h);
    closeSidebarMenu();
  }), 10);
}

function closeSidebarMenu() {
  document.querySelectorAll('.sidebar-menu').forEach(m => m.remove());
  document.querySelectorAll('.sidebar-more-btn.menu-open').forEach(b => b.classList.remove('menu-open'));
}

/** A chat's ⋯ on the chat side: everything its hover icons used to offer. */
function openChatMenu(id, e) {
  const c = chats.find(x => x.id === id) || {};
  openSidebarMenu(e, [
    [isChatPinned(id) ? 'Unpin' : 'Pin', ev => togglePinChat(id, ev)],
    ['Rename', ev => renameChat(id, ev)],
    ['Move to project…', ev => openMoveToProjectMenu(id, ev)],
    ...(c.mode === 'code' ? [] : [['Continue in a code session', ev => moveChatToCode(id, ev)]]),
    ['Export', ev => exportChat(id, ev)],
    [c.archived ? 'Unarchive' : 'Archive', ev => archiveChat(id, ev)],
    null,
    ['Delete', ev => removeChat(id, ev), 'remove'],
    ['Erase permanently…', ev => eraseChat(id, ev), 'remove'],
  ]);
}

/** Move to project…: the projects, opened at the same ⋯. */
function openMoveToProjectMenu(id, e) {
  const c = chats.find(x => x.id === id) || {};
  const rows = projects.map(p => [p.name, ev => moveChat(id, p.id, ev), p.id === c.projectId ? 'active' : '']);
  if (c.projectId) rows.push(null, ['Remove from project', ev => moveChat(id, '', ev)]);
  openSidebarMenu(e, rows.length ? rows : [['No projects yet', null, 'muted']]);
}

/** A chat project's ⋯. */
function openProjectMenu(id, e) {
  openSidebarMenu(e, [
    ['New chat', ev => newChatInProject(id, ev)],
    [isChatPinned(projectPinId(id)) ? 'Unpin' : 'Pin', ev => togglePinChat(projectPinId(id), ev)],
    ['Add files…', ev => addProjectFiles(id, ev)],
    ...sortByLatestItem(`in:${id}`),
    ...sortByLatestItem('projects', 'Sort projects by latest'),
    null,
    ['Delete project', ev => deleteProject(id, ev), 'remove'],
  ]);
}

/** A Code-side folder's ⋯: a new session in it, its path, or off the sidebar. */
function openCodeFolderMenu(id, e) {
  openSidebarMenu(e, [
    ['New session', () => newCodeSession(id)],
    ['Copy path', () => copyCodeFolderPath(id)],
    ...sortByLatestItem(`in:${id}`),
    ...sortByLatestItem('code-folders', 'Sort folders by latest'),
    null,
    ['Remove from sidebar', ev => removeCodeFolder(id, ev), 'remove'],
  ]);
}

// Apps on the Code side groups the apps' code sessions (ide-<appId>). It is
// not a folder, so nothing can be removed from disk or the server; Hide takes
// the group off this machine's sidebar until an app is opened in Code again.
const APPS_GROUP_ID = 'apps';
const APPS_GROUP_HIDDEN_KEY = 'lax_code_apps_hidden';

function isAppsGroupHidden() {
  try { return localStorage.getItem(APPS_GROUP_HIDDEN_KEY) === '1'; } catch { return false; }
}

function hideAppsGroup() {
  try { localStorage.setItem(APPS_GROUP_HIDDEN_KEY, '1'); } catch {}
  renderSidebar();
}

function showAppsGroup() {
  try { localStorage.setItem(APPS_GROUP_HIDDEN_KEY, '0'); } catch {}
}

/** Apps' ⋯. */
function openAppsGroupMenu(e) {
  openSidebarMenu(e, [
    ...sortByLatestItem('apps'),
    ['Hide from sidebar', () => hideAppsGroup()],
  ]);
}

/** No folder's ⋯, there once its sessions are in the user's order. */
function openNoFolderMenu(e) {
  openSidebarMenu(e, sortByLatestItem('no-folder'));
}

/** A code session's ⋯: pin, rename, and the two kinds of delete (src/session/remove.ts). */
function openCodeSessionMenu(id, e) {
  openSidebarMenu(e, [
    [isChatPinned(id) ? 'Unpin' : 'Pin', ev => togglePinChat(id, ev)],
    ['Rename', ev => renameChat(id, ev)],
    null,
    ['Delete', ev => removeChat(id, ev), 'remove'],
    ['Erase permanently…', ev => eraseChat(id, ev), 'remove'],
  ]);
}

function copyCodeFolderPath(id) {
  const path = (codeFolders || []).find(p => p.id === id)?.workspace;
  if (path && navigator.clipboard) navigator.clipboard.writeText(path).catch(() => alert(path));
}

/** Take a folder off the Code side (DELETE /api/projects/:id, which trashes
 *  the entry only: nothing on disk is touched). Its sessions are kept and
 *  move to No folder. */
function removeCodeFolder(id, e) {
  const name = (codeFolders || []).find(p => p.id === id)?.name || 'this folder';
  return deleteProject(id, e, `Remove ${name} from the sidebar? The folder on disk is not touched, and its sessions are kept under No folder.`);
}
