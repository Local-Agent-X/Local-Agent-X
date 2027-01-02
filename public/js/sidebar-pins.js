// ── App Shell: the sidebar's pinned chats and projects ──
// One Pinned group on top of the chat list, the same on the Chat and the Code
// side: pinned chats, code sessions and projects together, the latest first or in the
// order they were dragged into (the list pinned-chats, sidebar-order.js). A
// pinned chat leaves the plain list it was in (the chats, No folder) and stays
// inside its project, its code folder, Apps or Messaging as well. A project is
// pinned as project:<its id>, stays under Projects too, and opens its page.
//
// The pins are kept on the desktop (/api/sidebar/order, src/session/sidebar-order.ts),
// for every window and the phone, with a copy here for the first paint. They
// used to be each window's own, in localStorage's lax_pinned_chats. Those are
// handed over once (takeSavedPins): the ones handed over are noted, so a window
// still running the old page, which writes its whole old list again, brings
// back none of them, and one it pins meanwhile is still handed over.
//
// Loads after sidebar-mode.js, before the renderers.
// External deps: esc (shared-escape.js); apiFetch (shared-api.js); chats,
// pinnedChatIds, activeChat, projects (app-state.js); the order's helpers
// (sidebar-order.js); chatModeOf, codeSessionTitle, unfiledCodeSessions,
// nestUnderStarter, setSidebarMode (sidebar-mode.js); sidebarMoreButton
// (sidebar-menus.js); chatTitleHtml, chatTitleSettled (chat-title-typing.js);
// conversationNest, renderSidebar (app-sidebar-render.js); selectChat,
// openProjectPage (app-sidebar-actions.js).

const SAVED_PINS_KEY = 'lax_sidebar_pins';
const OLD_PINS_KEY = 'lax_pinned_chats';
const OLD_PINS_MOVED_KEY = 'lax_pinned_chats_moved';

function storedIds(key) {
  try {
    const ids = JSON.parse(localStorage.getItem(key) || '[]');
    return Array.isArray(ids) ? ids.filter(id => typeof id === 'string' && id) : [];
  } catch { return []; }
}
function storeIds(key, ids) {
  try { localStorage.setItem(key, JSON.stringify(ids)); } catch {}
}

/** This window's own old pins the desktop was not given yet. */
function oldPinsToMove() {
  const moved = new Set(storedIds(OLD_PINS_MOVED_KEY));
  return storedIds(OLD_PINS_KEY).filter(id => !moved.has(id));
}
function noteOldPinsMoved(ids) {
  storeIds(OLD_PINS_MOVED_KEY, [...new Set([...storedIds(OLD_PINS_MOVED_KEY), ...ids])]);
}

// The first paint's, until the desktop answers.
pinnedChatIds = [...new Set([...storedIds(SAVED_PINS_KEY), ...oldPinsToMove()])];

function isChatPinned(id) {
  return pinnedChatIds.includes(id);
}

/** A project as the pins name it, beside the chats' own ids (projectPin, src/session/sidebar-order.ts). */
function projectPinId(id) {
  return `project:${id}`;
}

const lastUsed = (x) => x.updatedAt || x.createdAt || 0;

/** When a project was last used: its newest chat, or, with none, when it last
 *  changed itself (as src/routes/agents/project-activity.ts has it for the phone). */
function projectLastActivity(p) {
  const own = chats.filter(c => c.projectId === p.id);
  return own.length ? Math.max(...own.map(lastUsed)) : lastUsed(p);
}

/** Show these pins, the desktop's, and any it was not given yet. */
function applyPinnedChats(pins) {
  if (!Array.isArray(pins)) return;
  storeIds(SAVED_PINS_KEY, pins);
  pinnedChatIds = [...new Set([...pins, ...oldPinsToMove()])];
  renderSidebar();
}

/** The sidebar's part of a settings change the desktop sent every window. */
function applySidebarSettings(sidebarOrder, pinnedChats) {
  if (sidebarOrder) applySidebarOrder(sidebarOrder);
  if (pinnedChats) applyPinnedChats(pinnedChats);
}

function postPins(change) {
  return apiFetch('/api/sidebar/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) });
}

/** The desktop's pins as it gave them when the app started: shown, and this
 *  window's own old ones handed over. Kept here and tried at the next start
 *  when they can't be. A server from before it kept pins gives none. */
async function takeSavedPins(pins) {
  if (!Array.isArray(pins)) return;
  applyPinnedChats(pins);
  const left = oldPinsToMove();
  if (!left.length) return;
  try {
    const r = await postPins({ adoptPins: left });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const saved = (await r.json()).pins;
    noteOldPinsMoved(left);
    applyPinnedChats(saved);
  } catch (e) {
    console.warn('[sidebar] the pins kept in this window were not handed over; the next start tries again:', e?.message || e);
  }
}

/** Pin a chat or a project (projectPinId), or unpin it: shown at once, put back when it can't be saved. */
async function setChatPinned(id, pinned) {
  const show = (on) => {
    pinnedChatIds = on ? [...pinnedChatIds.filter(x => x !== id), id] : pinnedChatIds.filter(x => x !== id);
    renderSidebar();
  };
  show(pinned);
  try {
    const r = await postPins({ pin: id, pinned });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    // Said to the desktop now, whatever this window's old list says of it.
    noteOldPinsMoved([id]);
  } catch (e) {
    show(!pinned);
    alert(`Couldn't ${pinned ? 'pin' : 'unpin'} the ${id.startsWith('project:') ? 'project' : 'chat'}: ` + (e?.message || e));
  }
}

/** Open a pinned chat or code session, with the sidebar on its side. */
function openPinnedChat(id) {
  const c = chats.find(x => x.id === id);
  if (c && chatModeOf(c) !== sidebarMode) setSidebarMode(chatModeOf(c));
  selectChat(id);
}

/** What a pinned row says of where it is from: its project or folder, else Code for a code session. */
function pinnedFrom(c) {
  const code = chatModeOf(c) === 'code';
  const home = (code ? codeFolders : projects).find(p => p.id === c.projectId);
  return home ? home.name : code ? 'Code' : '';
}

function pinnedRowHtml(c, sub) {
  const active = activeChat && activeChat.id === c.id;
  const code = chatModeOf(c) === 'code';
  const app = c.id.startsWith('ide-');
  const from = sub ? '' : pinnedFrom(c);
  const title = code ? codeSessionTitle(c) : chatTitleSettled(c);
  return `
    <div class="chat-item ${active ? 'active' : ''}${isChatPinned(c.id) ? ' pinned' : ''}${sub ? ' collab-sub' : ''}" data-chat-id="${esc(c.id)}" onclick="openPinnedChat(this.dataset.chatId)" role="option" aria-selected="${!!active}">
      <span class="chat-dot${typeof isChatActive === 'function' && isChatActive(c.id) ? ' active-pulse' : ''}"></span>
      <span class="chat-title" title="${esc(title)}">${sub ? '' : '<span class="pin-icon" title="Pinned">&#128204;</span> '}${app ? esc(title) : chatTitleHtml(c)}</span>
      ${from ? `<span class="chat-from">${esc(from)}</span>` : ''}
      ${sidebarMoreButton(`${code ? 'openCodeSessionMenu' : 'openChatMenu'}(this.closest('.chat-item').dataset.chatId,event)`, title)}
    </div>`;
}

function pinnedProjectHtml(p) {
  return `
    <div class="chat-item pinned" data-project-id="${esc(p.id)}" onclick="openProjectPage(this.dataset.projectId)">
      <span class="chat-title" title="${esc(p.name)}"><span class="pin-icon" title="Pinned">&#128204;</span> ${esc(p.name)}</span>
      <span class="chat-from">Project</span>
      ${sidebarMoreButton("openProjectMenu(this.closest('.chat-item').dataset.projectId,event)", p.name)}
    </div>`;
}

/** The pinned chats and projects, the last used first, or in the user's order. */
function pinnedInOrder() {
  const own = chats.filter(c => isChatPinned(c.id) && !c.archived && !isAgentsSideChat(c)).map(chat => ({ id: chat.id, chat, at: lastUsed(chat) }));
  const filed = projects.filter(p => isChatPinned(projectPinId(p.id))).map(project => ({ id: projectPinId(project.id), project, at: projectLastActivity(project) }));
  return inSidebarOrder('pinned-chats', [...own, ...filed].sort((a, b) => b.at - a.at));
}

/** The Pinned group: nothing when no pinned chat or project is listed. A chat
 *  that was in a plain list brings along the chats listed under it there. */
function pinnedGroupHtml() {
  const pinned = pinnedInOrder();
  if (!pinned.length) return '';
  const under = { ...conversationNest().under, ...nestUnderStarter({ top: unfiledCodeSessions(), under: {} }).under };
  const chatHtml = (c) => pinnedRowHtml(c) + (under[c.id] || []).filter(s => !isChatPinned(s.id)).map(s => pinnedRowHtml(s, true)).join('');
  const row = (x) => sidebarOrderRow(x.id, x.project ? pinnedProjectHtml(x.project) : chatHtml(x.chat));
  const label = `<div class="chat-group-label">Pinned${hasSidebarOrder('pinned-chats') ? ' ' + sortByLatestButton('pinned-chats') : ''}</div>`;
  return sidebarOrderList('pinned-chats', label + pinned.map(row).join(''));
}
