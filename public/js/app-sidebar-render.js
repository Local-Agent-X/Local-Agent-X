// ── App Shell: Sidebar rendering ──
// Pure HTML rendering for the projects/chats list. Reads state from
// app-state.js; called from action handlers and the sync layer whenever
// state changes.

const PROJECTS_VISIBLE_LIMIT = 4;

function projectSortKey(p) {
  // Last-accessed first, then fall back to project's own updatedAt/createdAt
  // so projects with no recorded access still have a stable order.
  return projectLastAccessed[p.id] || p.updatedAt || p.createdAt || 0;
}

/** The projects in the user's order, or the last opened first (sidebar-order.js). */
function projectsInOrder() {
  return inSidebarOrder('projects', [...projects].sort((a, b) => projectSortKey(b) - projectSortKey(a)));
}

/** A project's chats, in the user's order or the latest first: under its row and on its page. */
function projectChats(id) {
  return inSidebarOrder(`in:${id}`, chats.filter(c => c.projectId === id && chatModeOf(c) === 'chat'));
}

function renderProjectRow(p) {
  const expanded = expandedProjects.has(p.id);
  const count = projectChatsCount(p.id);
  const list = `in:${p.id}`;
  const pChats = projectChats(p.id);
  return sidebarOrderRow(p.id, `
    <div class="project-item ${expanded ? 'expanded' : ''}" data-project-id="${esc(p.id)}" onclick="toggleProject(this.dataset.projectId)">
      <span class="project-arrow">&#9654;</span>
      <span class="project-name" onclick="openProjectFromRow(this.closest('.project-item').dataset.projectId,event)" title="Open ${esc(p.name)}">${esc(p.name)}</span>
      ${count ? `<span class="project-count">${count}</span>` : ''}
      ${sidebarMoreButton("openProjectMenu(this.closest('.project-item').dataset.projectId,event)", p.name)}
      <button class="project-new-chat" onclick="newChatInProject(this.closest('.project-item').dataset.projectId,event)" title="New chat in this project">+</button>
    </div>
    <div class="project-chats">
      ${expanded && typeof renderProjectDocs === 'function' ? renderProjectDocs(p.id) : ''}
      ${sidebarOrderList(list, pChats.map(c => sidebarOrderRow(c.id, `
        <div class="chat-item ${activeChat && activeChat.id === c.id ? 'active' : ''}" data-chat-id="${esc(c.id)}" onclick="selectChat(this.dataset.chatId)">
          <span class="chat-dot${typeof isChatActive==='function'&&isChatActive(c.id)?' active-pulse':''}"></span>
          <span class="chat-title" title="${esc(chatTitleSettled(c))}">${chatTitleHtml(c)}</span>
          ${sidebarMoreButton("openChatMenu(this.closest('.chat-item').dataset.chatId,event)", chatTitleSettled(c))}
        </div>
      `)).join(''))}
      ${pChats.length === 0 ? '<div style="padding:4px 8px;font-size:.7rem;color:var(--muted)">No chats</div>' : ''}
    </div>
  `);
}

function renderProjects() {
  // A folded Projects section hides this list (sidebar-sections.js).
  const el = document.getElementById('project-list');
  if (sidebarHeldForDrag()) return;
  if (!el) return;
  if (projects.length === 0) {
    el.innerHTML = '<div style="padding:4px 12px;font-size:.72rem;color:var(--muted)">No projects yet</div>';
    return;
  }
  const sorted = projectsInOrder();
  // In the user's own order every project shows: opening one from More could not bring it up.
  const visible = hasSidebarOrder('projects') ? sorted : sorted.slice(0, PROJECTS_VISIBLE_LIMIT);
  const hiddenCount = Math.max(0, sorted.length - visible.length);
  const moreBtn = hiddenCount > 0
    ? `<div class="project-more" onclick="showAllProjectsMenu(event)">&#8943; More (${hiddenCount})</div>`
    : '';
  el.innerHTML = sidebarOrderList('projects', visible.map(renderProjectRow).join('')) + moreBtn;
}

/** A personal agent's chat or a room: listed in the Agents and Rooms sections
 *  (personal-agents.js, rooms.js), not among the chats. */
function isAgentsSideChat(c) {
  return (!!window.laxPersonalAgents && window.laxPersonalAgents.isAgentChat(c.id)) || (!!window.laxRooms && window.laxRooms.isRoomChat(c.id));
}

const isWhatsAppChat = (c) => !!c.id && c.id.startsWith('wa-');
const isTelegramChat = (c) => !!c.id && c.id.startsWith('tg-');

/** The chats in no project. */
function unfiledChats() {
  return chats.filter(c => !c.projectId && !c.archived && chatModeOf(c) === 'chat' && !isAgentsSideChat(c));
}

/** Those but the messaging bridges': a collab's model chats under the chat it was
 *  started from (chat-collab.js), and a chat started from another (a build's
 *  lead) under the chat that started it. */
function conversationNest() {
  const regular = unfiledChats().filter(c => !isWhatsAppChat(c) && !isTelegramChat(c));
  return nestUnderStarter(window.laxCollab ? window.laxCollab.nest(regular) : { top: regular, under: {} });
}

function renderChatList() {
  const el = document.getElementById('chat-list');
  if (!el) return;
  if (sidebarHeldForDrag()) return;
  // The code side lists code sessions by folder (sidebar-mode.js).
  if (typeof sidebarMode !== 'undefined' && sidebarMode === 'code') { renderCodeSidebar(el, pinnedGroupHtml()); return; }

  const waChats = unfiledChats().filter(isWhatsAppChat);
  const tgChats = unfiledChats().filter(isTelegramChat);
  const nested = conversationNest();

  const renderItem = (c) => {
    const isPinned = isChatPinned(c.id);
    return `
    <div class="chat-item ${activeChat && activeChat.id === c.id ? 'active' : ''}${isPinned ? ' pinned' : ''}" data-chat-id="${esc(c.id)}" onclick="selectChat(this.dataset.chatId)" role="option" aria-selected="${activeChat && activeChat.id === c.id}">
      <span class="chat-dot${typeof isChatActive==='function'&&isChatActive(c.id)?' active-pulse':''}"></span>
      <span class="chat-title" title="${esc(chatTitleSettled(c))}">${isPinned ? '<span class="pin-icon" title="Pinned">&#128204;</span> ' : ''}${chatTitleHtml(c)}</span>
      ${sidebarMoreButton("openChatMenu(this.closest('.chat-item').dataset.chatId,event)", chatTitleSettled(c))}
    </div>
  `;
  };

  // WhatsApp section
  const waEl = document.getElementById('wa-chat-list');
  const waSection = document.getElementById('wa-chats-section');
  if (waEl && waSection) {
    if (waChats.length > 0) { waSection.style.display = ''; waEl.innerHTML = waChats.map(renderItem).join(''); }
    else { waSection.style.display = 'none'; }
  }

  // Telegram section
  const tgEl = document.getElementById('tg-chat-list');
  const tgSection = document.getElementById('tg-chats-section');
  if (tgEl && tgSection) {
    if (tgChats.length > 0) { tgSection.style.display = ''; tgEl.innerHTML = tgChats.map(renderItem).join(''); }
    else { tgSection.style.display = 'none'; }
  }

  // Mobile wrapper: hidden entirely when both subsections are empty. Folding
  // it shut hides its body (sidebar-sections.js).
  const mobileSection = document.getElementById('mobile-section');
  if (mobileSection) {
    const hasAny = waChats.length > 0 || tgChats.length > 0;
    mobileSection.style.display = hasAny ? '' : 'none';
  }

  // Group regular conversations by date
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterdayStart = todayStart - 86400000;
  const weekStart = todayStart - 7 * 86400000;

  const groups = { today: [], yesterday: [], week: [], older: [] };
  for (const c of nested.top) {
    if (isChatPinned(c.id)) continue; // under Pinned, above
    const t = c.updatedAt || c.createdAt || 0;
    if (t >= todayStart) groups.today.push(c);
    else if (t >= yesterdayStart) groups.yesterday.push(c);
    else if (t >= weekStart) groups.week.push(c);
    else groups.older.push(c);
  }

  const pinned = pinnedGroupHtml(); // sidebar-pins.js
  let html = pinned;
  const renderSub = (c) => renderItem(c).replace('class="chat-item ', 'class="chat-item collab-sub ');
  const renderWithSubs = (c) => renderItem(c) + (nested.under[c.id] || []).filter(s => !isChatPinned(s.id)).map(renderSub).join('');
  const renderGroup = (label, items) => {
    if (items.length === 0) return '';
    return `<div class="chat-group-label">${label}</div>` + items.map(c => sidebarOrderRow(c.id, renderWithSubs(c))).join('');
  };
  // One list to move in, whatever day a chat is under. In the user's order the days no longer fit, so they go.
  const dated = inSidebarOrder('chats', [...groups.today, ...groups.yesterday, ...groups.week, ...groups.older]);
  html += sidebarOrderList('chats', hasSidebarOrder('chats')
    ? renderGroup(`Your order ${sortByLatestButton('chats')}`, dated)
    : renderGroup('Today', groups.today) + renderGroup('Yesterday', groups.yesterday) + renderGroup('This Week', groups.week) + renderGroup('Older', groups.older));

  // Archived section — collapsed by default, click label to toggle visibility
  const archivedChats = chats.filter(c => c.archived && chatModeOf(c) === 'chat' && !c.id?.startsWith('wa-') && !c.id?.startsWith('tg-') && !isAgentsSideChat(c));
  if (archivedChats.length > 0) {
    const isOpen = localStorage.getItem('lax_archived_open') === '1';
    html += `<div class="chat-group-label" style="cursor:pointer;user-select:none" onclick="toggleArchivedSection()">${isOpen ? '&#9662;' : '&#9656;'} Archived (${archivedChats.length})</div>`;
    if (isOpen) {
      html += archivedChats.map(renderItem).join('');
    }
  }

  el.innerHTML = pinned || nested.top.length || archivedChats.length ? html : '<div style="padding:8px 12px;font-size:.72rem;color:var(--muted)">No chats yet. Click + New Chat.</div>';
}

function toggleArchivedSection() {
  const open = localStorage.getItem('lax_archived_open') === '1';
  localStorage.setItem('lax_archived_open', open ? '0' : '1');
  renderChatList();
}

function renderSidebar() {
  renderProjects();
  renderChatList();
  if (window.laxPersonalAgents) window.laxPersonalAgents.renderSection();
  if (window.laxRooms) window.laxRooms.renderSection();
  if (window.laxProjects) window.laxProjects.refresh();
}
