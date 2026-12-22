// ── Chat: the composer's scope chips ──
//
// What sits between the Plan chip and the model chip: where this conversation
// works. A chat shows its project picker. A code session shows the folder it
// works in and, when that folder is a git repository, the branch it is on. A
// code session's project is a folder (src/session/project-folder.ts), which
// the picker never listed: it read "No project" there, and choosing a chat
// project from it replaced the session's folder (2026-12-22).
//
// The folder and branch come from the server (GET /api/session-folder/git),
// which knows a session's own copy of its project; until it answers, the
// folder the sidebar files the session under stands in. Each chip opens a
// small menu in #scope-menu, a composer popover outside the innerHTML-rebuilt
// #composer-chips, dismissed by the composer's one dismiss path
// (chat-composer-menus.js). Nothing here changes a branch.
//
// External deps (classic-script globals):
//   - esc                                   (shared.js)
//   - apiJson, sessionFolderQuery           (shared-api.js)
//   - chatModeOf                            (sidebar-mode.js)
//   - codeFolders                           (app-state.js)
//   - showInFolder                          (shared-dom.js)
//   - updateStatusBar                       (chat-status-bar.js)
//   - composerPopAbove, closeModelMenu, closeVoicePop
//                                           (chat-composer-menus.js)
//   - closeComposerOverflow                 (chat-composer-overflow.js)
//   - agentFeedsOpen, toggleAgentFeeds, switchSidePanelTab (the side panel)

// How long a folder and branch are shown before the server is asked again on
// the status bar's own tick; a render the user caused asks sooner.
const CODE_SCOPE_TTL_MS = 15000;
const CODE_SCOPE_FORCED_TTL_MS = 2000;

// chat id → { folder, branch, detached, askedAt, asking }. `folder` is
// undefined until the server has answered once.
const _codeScope = {};
// Which chip's menu is open: 'folder', 'branch' or ''.
let _scopeMenuKind = '';

const SCOPE_ICON = {
  folder: '<svg class="sc-icon" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M1.5 4v8.5h13v-7H8L6.5 3.5h-5z"/></svg>',
  branch: '<svg class="sc-icon" viewBox="0 0 16 16" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="4" cy="3.5" r="1.6"/><circle cx="4" cy="12.5" r="1.6"/><circle cx="12" cy="5.5" r="1.6"/><path d="M4 5.1v5.8M12 7.1c0 2.7-8 1.5-8 3.8"/></svg>',
};

/** The chips between Plan and the model chip, for the chat on screen. */
function laxScopeChipsHtml(force) {
  const chat = window.activeChat;
  return chat && chatModeOf(chat) === 'code' ? codeScopeChipsHtml(chat, force) : projectPickerHtml(chat);
}

/** A chat's project: the one whose documents the agent reads in this chat. */
function projectPickerHtml(chat) {
  const live = Array.isArray(window.projects) ? window.projects : [];
  const active = (chat && chat.projectId) || '';
  let opts = `<option value="">No project</option>`;
  for (const p of live) {
    opts += `<option value="${esc(p.id)}"${p.id === active ? ' selected' : ''}>${esc(p.name)}</option>`;
  }
  return `<select id="project-quick-select" class="status-select" onchange="quickSwitchProject(this.value)" title="The project this chat belongs to. The agent reads that project's documents in this chat.">${opts}</select>`;
}

async function quickSwitchProject(projectId) {
  // Persist the project assignment on the active chat. The chat-send
  // path picks up streamChat.projectId on the next message, so the
  // selection takes effect from the user's next turn forward.
  if (!window.activeChat) return;
  if (projectId) window.activeChat.projectId = projectId;
  else delete window.activeChat.projectId;
  window.activeChat.updatedAt = Date.now();
  try { if (typeof window.saveChats === 'function') window.saveChats(); } catch {}
  try { if (typeof window.renderSidebar === 'function') window.renderSidebar(); } catch {}
}

/** What is known of where a code session works: the server's answer, or
 *  until there is one, the folder the sidebar files it under. */
function codeScopeOf(chat) {
  const known = _codeScope[chat.id];
  if (known && known.folder !== undefined) return known;
  const filed = (typeof codeFolders !== 'undefined' ? codeFolders : []).find(p => p.id === chat.projectId);
  return { folder: (filed && filed.workspace) || null, branch: null, detached: false };
}

/** Ask the server where this session works, unless it was asked just now. */
function refreshCodeScope(chat, force) {
  const entry = _codeScope[chat.id] || (_codeScope[chat.id] = { askedAt: 0, asking: false });
  const ttl = force ? CODE_SCOPE_FORCED_TTL_MS : CODE_SCOPE_TTL_MS;
  if (entry.asking || Date.now() - entry.askedAt < ttl) return;
  entry.asking = true;
  apiJson('/api/session-folder/git?' + sessionFolderQuery(chat)).then((data) => {
    const next = { folder: (data && data.folder) || null, branch: (data && data.branch) || null, detached: !!(data && data.detached) };
    const changed = entry.folder !== next.folder || entry.branch !== next.branch || entry.detached !== next.detached;
    Object.assign(entry, next);
    if (changed && typeof updateStatusBar === 'function') updateStatusBar();
  }).catch(() => {
    // The server could not say: the chips keep what they show and ask again later.
  }).finally(() => { entry.asking = false; entry.askedAt = Date.now(); });
}

function scopeChip(kind, label, title) {
  const open = _scopeMenuKind === kind ? ' open' : '';
  return `<button id="code-${kind}-chip" type="button" class="scope-chip${open}" onclick="toggleScopeMenu(event,'${kind}')" aria-haspopup="menu" title="${esc(title)}">${SCOPE_ICON[kind]}<span class="sc-name">${esc(label)}</span></button>`;
}

/** A code session's folder chip and, in a git repository, its branch chip. */
function codeScopeChipsHtml(chat, force) {
  refreshCodeScope(chat, force);
  const scope = codeScopeOf(chat);
  if (!scope.folder) {
    return `<span id="code-folder-chip" class="scope-chip none" title="This session has no project folder. It works in the workspace.">${SCOPE_ICON.folder}<span class="sc-name">No folder</span></span>`;
  }
  const name = scope.folder.split(/[\\/]/).filter(Boolean).pop() || scope.folder;
  const folderChip = scopeChip('folder', name, scope.folder);
  if (!scope.branch) return folderChip;
  const title = scope.detached ? `Not on a branch: at commit ${scope.branch}` : `On branch ${scope.branch}`;
  return folderChip + scopeChip('branch', scope.branch, title);
}

function _scopeMenuEl() { return document.getElementById('scope-menu'); }

function closeScopeMenu() {
  const menu = _scopeMenuEl();
  if (menu) { menu.style.display = 'none'; menu.innerHTML = ''; }
  _scopeMenuKind = '';
  document.querySelectorAll('.scope-chip.open').forEach(c => c.classList.remove('open'));
}

function revealLabel() {
  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  if (/win/i.test(platform)) return 'Show in Explorer';
  if (/mac/i.test(platform)) return 'Show in Finder';
  return 'Show in file manager';
}

/** The chip says "Copied" for a moment; the next status-bar render restores it. */
function copyScopeText(kind, text) {
  if (!text || !navigator.clipboard) return;
  navigator.clipboard.writeText(text).then(() => {
    const name = document.querySelector(`#code-${kind}-chip .sc-name`);
    if (!name) return;
    name.textContent = 'Copied';
    setTimeout(() => { if (typeof updateStatusBar === 'function') updateStatusBar(true); }, 1200);
  }).catch(() => alert(text));
}

/** The side panel's Terminal tab, whose shell opens in this chat's folder. */
function openScopeTerminal() {
  if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen && typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
  if (typeof switchSidePanelTab === 'function') switchSidePanelTab('terminal');
}

/** A chip's menu as [label, action] rows. Showing a folder and a terminal are
 *  the desktop app's; a browser tab is offered what it can do. */
function scopeMenuItems(kind, scope) {
  if (kind === 'branch') return [['Copy branch name', () => copyScopeText('branch', scope.branch)]];
  const desktop = window.desktop || {};
  const items = [];
  if (desktop.revealFile && typeof showInFolder === 'function') items.push([revealLabel(), () => showInFolder(scope.folder)]);
  items.push(['Copy path', () => copyScopeText('folder', scope.folder)]);
  if (desktop.terminal) items.push(['Open in terminal', openScopeTerminal]);
  return items;
}

function toggleScopeMenu(ev, kind) {
  if (ev) ev.stopPropagation();
  const menu = _scopeMenuEl();
  const chat = window.activeChat;
  if (!menu || !chat) return;
  if (_scopeMenuKind === kind) { closeScopeMenu(); return; }
  closeScopeMenu();
  try { if (typeof closeModelMenu === 'function') closeModelMenu(); } catch {}
  try { if (typeof closeVoicePop === 'function') closeVoicePop(); } catch {}
  const scope = codeScopeOf(chat);
  const items = scopeMenuItems(kind, scope);
  const about = kind === 'folder' ? scope.folder : '';
  menu.innerHTML = `<div class="mm-col">${about ? `<div class="scope-menu-path">${esc(about)}</div>` : ''}`
    + items.map((it, i) => `<button class="mm-row" data-i="${i}" role="menuitem">${esc(it[0])}</button>`).join('') + `</div>`;
  for (const row of menu.querySelectorAll('.mm-row[data-i]')) {
    row.addEventListener('click', (e) => {
      e.stopPropagation();
      closeScopeMenu();
      items[Number(row.dataset.i)][1]();
    });
  }
  _scopeMenuKind = kind;
  menu.style.display = 'block';
  // A chip folded behind ⋯ is inside that popover: the menu takes its place.
  const chip = document.getElementById(`code-${kind}-chip`);
  const folded = chip && chip.closest('#composer-overflow-items.composer-pop');
  if (folded) {
    try { if (typeof closeComposerOverflow === 'function') closeComposerOverflow(); } catch {}
    menu.style.left = '';
    menu.style.bottom = '';
  } else if (chip) {
    chip.classList.add('open');
    if (typeof composerPopAbove === 'function') composerPopAbove(menu, chip);
  }
}
