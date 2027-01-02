// ── App Shell: Sidebar interactive mutations ──
// Chat CRUD, project CRUD, tag/pin mutations, and the move/tag context menus.
// All state lives in app-state.js; sync helpers in app-sync.js. This file is
// purely user-driven mutations + the small menus that drive them.

/** Why the server refused a change, for alert(): its own words, or the status. */
async function refusalReason(r) {
  const body = await r.json().catch(() => ({}));
  return body?.error || `HTTP ${r.status}`;
}

/** Did the server refuse because it has no such chat? Then the change is this
 *  page's alone to make. A new chat has no record there until its first message
 *  (404), and one named after an app called `my.app` has an id the server's
 *  session routes call invalid (400). A chat the server has listed is its own. */
function onlyOnThisPage(r, chat) {
  return (r.status === 404 || r.status === 400) && !chat?.serverBacked;
}

// ── Pin actions ──
function togglePinChat(id, e) {
  e.stopPropagation();
  return setChatPinned(id, !isChatPinned(id)); // sidebar-pins.js
}

// ── Project CRUD ──
async function newProject() {
  const name = await askText('Project name:');
  if (!name) return;
  try {
    const r = await fetch(`${API}/api/projects/from-starter`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ name, description: '', agentIds: [] }),
    });
    if (!r.ok) { alert(`Couldn't create the project: ${await refusalReason(r)}`); return; }
    const made = await r.json().catch(() => null);
    await syncProjectsFromServer();
    if (made?.id && window.laxProjects) openProjectPage(made.id);
  } catch (e) { alert('Couldn\'t create the project: ' + (e?.message || e)); }
}

/** Delete a project, or take a code folder off the Code side (sidebar-mode.js
 *  passes its own question); either way its chats are kept. */
async function deleteProject(id, e, question) {
  e.stopPropagation();
  if (!confirm(question || 'Delete this project? Chats inside it will be detached but kept.')) return;
  try {
    const res = await fetch(`${API}/api/projects/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    if (!res.ok) {
      // Without this check the delete looked like it succeeded — the
      // fetch resolved fine on 404/403/500 — then syncProjectsFromServer
      // brought the project back from the backend and the user thought
      // "it keeps coming back." Surface the real failure instead.
      alert(`Couldn't delete the project: ${await refusalReason(res)}`);
      await syncProjectsFromServer();
      return;
    }
    // Detach any chats that were nested under this project. Chats stay
    // in localStorage; deleting a server project doesn't delete chats.
    chats.forEach(c => { if (c.projectId === id) delete c.projectId; });
    saveChats();
    if (window.laxProjects && currentRoute() === `projects/${id}`) navigate('projects');
    await syncProjectsFromServer();
  } catch (err) { alert('Couldn\'t delete the project: ' + (err?.message || err)); }
}

function toggleProject(id) {
  if (expandedProjects.has(id)) {
    expandedProjects.delete(id);
  } else {
    expandedProjects.add(id);
    touchProject(id);
  }
  renderSidebar();
}

/** Show a project's page (project-page.js), its chats open beside it in the sidebar. */
function openProjectPage(id) {
  if (sidebarMode !== 'chat') setSidebarMode('chat');
  expandedProjects.add(id);
  touchProject(id);
  renderSidebar();
  navigate(`projects/${id}`);
}

/** A click on a project's name opens its page; on the page already shown it
 *  folds the row, as a click anywhere else on the row does. */
function openProjectFromRow(id, e) {
  e.stopPropagation();
  if (currentRoute() === `projects/${id}`) toggleProject(id);
  else openProjectPage(id);
}

function projectChatsCount(pid) { return chats.filter(c => c.projectId === pid && chatModeOf(c) === 'chat').length; }

function showAllProjectsMenu(e) {
  if (e) { e.stopPropagation(); }
  document.querySelectorAll('.projects-flyout').forEach(m => m.remove());
  const flyout = document.createElement('div');
  flyout.className = 'projects-flyout';
  const sorted = projectsInOrder();
  flyout.innerHTML = sorted.map(p => {
    const count = projectChatsCount(p.id);
    return `<div class="projects-flyout-item" data-project-id="${esc(p.id)}" onclick="openProjectFromFlyout(this.dataset.projectId,event)">`
      + `<span class="projects-flyout-name">${esc(p.name)}</span>`
      + (count ? `<span class="projects-flyout-count">${count}</span>` : '')
      + `</div>`;
  }).join('') || '<div class="projects-flyout-empty">No projects</div>';
  // Anchor to the clicked More button: align top, push horizontally past the sidebar.
  const anchor = e?.target?.closest('.project-more');
  document.body.appendChild(flyout);
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    const sidebar = document.getElementById('sidebar');
    const sbRight = sidebar ? sidebar.getBoundingClientRect().right : rect.right;
    flyout.style.top = Math.max(8, rect.top) + 'px';
    flyout.style.left = (sbRight + 6) + 'px';
  } else {
    flyout.style.top = '80px';
    flyout.style.left = '260px';
  }
  setTimeout(() => {
    document.addEventListener('click', function h(ev) {
      if (flyout.contains(ev.target)) return;
      flyout.remove();
      document.removeEventListener('click', h);
    });
  }, 10);
}

function openProjectFromFlyout(id, e) {
  if (e) { e.stopPropagation(); }
  document.querySelectorAll('.projects-flyout').forEach(m => m.remove());
  // Its access time is bumped too, so it surfaces into the top-4.
  openProjectPage(id);
  // Scroll the now-visible project into view.
  requestAnimationFrame(() => {
    const items = document.querySelectorAll('#project-list .project-item');
    for (const item of items) {
      if (item.dataset.projectId === id) {
        item.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        break;
      }
    }
  });
}

// Move to project… in a chat's ⋯ menu (sidebar-menus.js) and the composer's
// project picker (chat-scope-chips.js) land here.
// The server's copy is what every sync reads back, so the move is made there
// first and shown once it is saved; an empty projectId takes the chat out.
async function moveChat(chatId, projectId, e) {
  if (e) e.stopPropagation();
  const asked = chats.find(c => c.id === chatId);
  if (!asked) return;
  let filedAt;
  try {
    const r = await apiFetch(`/api/sessions/${encodeURIComponent(chatId)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: projectId || null }) });
    // A new chat's first message carries its project.
    if (!r.ok && !onlyOnThisPage(r, asked)) {
      alert(`Couldn't move the chat: ${await refusalReason(r)}`);
      return;
    }
    if (r.ok) filedAt = (await r.json()).filedAt;
  } catch (err) { alert('Couldn\'t move the chat: ' + (err?.message || err)); return; }
  // Looked up again: a sync during the request may have replaced the object.
  const chat = chats.find(c => c.id === chatId);
  if (!chat) return;
  if (projectId) chat.projectId = projectId; else delete chat.projectId;
  chat._movedAt = Date.now();
  if (filedAt) chat._filedAt = filedAt;
  saveChats(); renderSidebar();
}

// ── Chat CRUD ──
// First-install greeting removed 2026-05-17. The canned bubble felt fake
// (pre-written string injected into an empty chat before any real
// interaction). The agent now greets the user as part of its FIRST real
// LLM reply — see the "First-turn identity ask" rule in config/system-prompt.md.
// Identity-extract pipeline on the user's reply is unchanged.
function newChat(projectId, mode, id) {
  activeChat = { id: id || ('chat-' + uid()), title: mode === 'code' ? 'New code session' : 'New Chat', messages: [], createdAt: Date.now(), updatedAt: Date.now() };
  if (projectId) activeChat.projectId = projectId;
  // A code session (src/session/mode.ts); the server fixes it on the first message.
  if (mode === 'code') activeChat.mode = 'code';
  try { window.activeChat = activeChat; } catch {}
  chats.unshift(activeChat);
  // The box shows this chat's (empty) draft; the last chat's is put away.
  try { if (window.laxComposer) window.laxComposer.syncScope(); } catch {}
  // Expand the project the new chat lives under so the user can see it.
  if (projectId && typeof expandedProjects !== 'undefined') expandedProjects.add(projectId);
  // No canned greeting — agent generates a real first reply when the user
  // sends their first message (see system-prompt.md "First-turn identity ask").
  saveChats(); renderSidebar();
  // Re-render the status bar against the new activeChat (mirrors selectChat)
  // — otherwise the Plan chip keeps its stale no-chat disabled state until
  // the next 10s tick even though clicking would work.
  try { if (typeof window.updateStatusBar === 'function') window.updateStatusBar(true); } catch {}
  navigate('chat');
  // Bind the browser panel to the new chat (no view yet — panel stays as-is
  // until the agent opens a page in it).
  try { if (window.laxBrowserSessionBind) window.laxBrowserSessionBind.bindSession(activeChat.id); } catch {}
  try { if (window.laxPreviewTab) window.laxPreviewTab.onChatChanged(); } catch {}
  // The Agents and Artifacts tabs list this chat's own (chat-artifacts.js).
  try { if (window.laxSidePanelChat) window.laxSidePanelChat.onChatChanged(); } catch {}
  try { if (window.showChatContext) window.showChatContext(activeChat); } catch {}
  // The tile grid puts this chat's pane where its live view was (chat-tiles.js).
  try { if (window.laxChatTiles) window.laxChatTiles.onChatChanged(); } catch {}
  if (window.renderMessages) renderMessages();
  // New chat is never streaming — reset UI
  const stopBtn = document.getElementById('stop-btn');
  const sendBtn = document.getElementById('send-btn');
  if (stopBtn) stopBtn.style.display = 'none';
  if (sendBtn) sendBtn.disabled = false;
  focusChatInput();
}

// Focus the message textarea after the page-switch spring has applied. Two
// rAFs put us past Electron's first paint where focus() otherwise no-ops
// (renderer reports the element isn't yet focusable). Browser tabs don't
// hit this because their focus subsystem doesn't gate on paint timing.
function focusChatInput() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const ta = document.getElementById('msg-input');
    if (ta && !ta.disabled) ta.focus();
  }));
}

function newChatInProject(projectId, e) {
  if (e) { e.stopPropagation(); e.preventDefault(); }
  if (!projectId) return;
  touchProject(projectId);
  newChat(projectId);
}

function selectChat(id) {
  activeChat = chats.find(c => c.id === id) || null;
  try { window.activeChat = activeChat; } catch {}
  // The box shows this chat's draft; the last chat's is put away.
  try { if (window.laxComposer) window.laxComposer.syncScope(); } catch {}
  if (activeChat && activeChat.projectId) touchProject(activeChat.projectId);
  renderSidebar();
  try { if (typeof window.updateStatusBar === 'function') window.updateStatusBar(); } catch {}
  navigate('chat');
  // Entry render: land on the latest message (see renderMessages scroll gate).
  window._chatScrollBottomNext = true;
  if (window.renderMessages) renderMessages();
  // Update send/stop button state for THIS chat. Per-session via isStreaming()
  // so switching to a chat that has a stream running (while another stream is
  // also active in a different session) correctly shows its Stop button.
  const isThisChatStreaming = !!(typeof window.isStreaming === 'function' && window.isStreaming(id));
  const stopBtn = document.getElementById('stop-btn');
  const sendBtn = document.getElementById('send-btn');
  if (stopBtn) stopBtn.style.display = isThisChatStreaming ? 'flex' : 'none';
  // Step 4: send-btn always enabled. When this chat is streaming, the
  // sendMessage handler routes the message as an interject into the
  // running turn. When not streaming, normal new-turn flow. The visual
  // mode (inject vs send) + the toolbar STREAMING pill are driven from
  // updateStreamUI() — single source of truth, re-evaluated on store
  // changes via subscribeAll. Call it here on chat-switch so we don't
  // carry stale UI for the previous chat.
  if (sendBtn) sendBtn.disabled = false;
  try { if (typeof updateStreamUI === 'function') updateStreamUI(); } catch {}
  // Subscribe to this chat's events via WS
  if (window.chatWs && window.chatWs.readyState === WebSocket.OPEN) {
    window.chatWs.send(ChatStreamStore.subscribeFrame(id));
  }
  // Bind the browser panel to this chat so its own agent view is surfaced (and
  // the previous chat's browser stays alive, detached, in the pool).
  try { if (window.laxBrowserSessionBind) window.laxBrowserSessionBind.bindSession(id); } catch {}
  // The Preview tab shows this chat's app, if it is a code session on one.
  try { if (window.laxPreviewTab) window.laxPreviewTab.onChatChanged(); } catch {}
  // The Agents and Artifacts tabs list this chat's own (chat-artifacts.js).
  try { if (window.laxSidePanelChat) window.laxSidePanelChat.onChatChanged(); } catch {}
  try { if (window.showChatContext) window.showChatContext(activeChat); } catch {}
  // The tile grid puts this chat's pane where its live view was (chat-tiles.js).
  try { if (window.laxChatTiles) window.laxChatTiles.onChatChanged(); } catch {}
  focusChatInput();
  // Lazy hydration: if the sidebar handed us a metadata stub (or a known-stale
  // local copy), fetch the full session JSON now. One fetch per click instead
  // of N on page load. Skip while the chat is active — streaming OR mid-finalize
  // (status off 'streaming' but the turn's user message + reply aren't yet
  // persisted server-side). Hydrating in that window would fetch a stale
  // snapshot and clobber the in-flight turn.
  const isThisChatActive = !!(typeof window.isActive === 'function' && window.isActive(id));
  if (activeChat && activeChat._needsHydrate && !isThisChatActive) {
    hydrateChat(activeChat, { entry: true }).catch(e => console.warn('[hydrate] failed:', e?.message));
  }
}

// A chat's delete button offers the two kinds of delete (src/session/remove.ts):
// Delete takes it out of the chat lists on every device and the agent keeps
// it in memory; Erase removes it for good, here and on synced machines.
function deleteChat(id, e) {
  e.stopPropagation();
  document.querySelectorAll('.projects-flyout').forEach(m => m.remove());
  const menu = document.createElement('div');
  menu.className = 'projects-flyout';
  menu.innerHTML =
    `<div class="projects-flyout-item" data-chat-id="${esc(id)}" onclick="removeChat(this.dataset.chatId,event)" title="It leaves your chat lists everywhere. The agent still remembers it.">`
    + `<span class="projects-flyout-name">Delete</span><span class="projects-flyout-count">kept in memory</span></div>`
    + `<div class="projects-flyout-item" data-chat-id="${esc(id)}" onclick="eraseChat(this.dataset.chatId,event)" title="Deleted for good, here and on your synced devices.">`
    + `<span class="projects-flyout-name">Erase permanently…</span></div>`;
  document.body.appendChild(menu);
  const rect = (e.target.closest('button') || e.target).getBoundingClientRect();
  menu.style.top = Math.min(rect.bottom + 4, window.innerHeight - 100) + 'px';
  menu.style.left = Math.max(8, rect.right - 220) + 'px';
  setTimeout(() => {
    document.addEventListener('click', function h(ev) {
      if (menu.contains(ev.target)) return;
      menu.remove();
      document.removeEventListener('click', h);
    });
  }, 10);
}

function closeDeleteMenu(e) {
  if (e) e.stopPropagation();
  document.querySelectorAll('.projects-flyout').forEach(m => m.remove());
}

// Take a chat off this tab's sidebar at once; the server's list says the same.
function dropChatLocally(id) {
  chats = chats.filter(c => c.id !== id);
  if (activeChat && activeChat.id === id) activeChat = null;
  markDeleted(id);
  // Its draft, history and unconfirmed messages go with it.
  try { if (window.laxComposer) window.laxComposer.forgetChat(id); } catch {}
  // A deleted chat's shell goes with it (terminal-panel.js).
  try { if (window.laxTerminalPanel && window.laxTerminalPanel.onChatRemoved) window.laxTerminalPanel.onChatRemoved(id); } catch {}
  saveChats(); renderSidebar();
  if (window.renderMessages) renderMessages();
  try { if (window.laxBrowserSessionBind) window.laxBrowserSessionBind.bindSession(activeChat ? activeChat.id : null); } catch {}
  // After the bind, so the pane is off the deleted chat before its tabs close.
  try { if (window.laxBrowserSessionBind && window.laxBrowserSessionBind.closeChat) window.laxBrowserSessionBind.closeChat(id); } catch {}
  try { if (window.laxSidePanelChat) window.laxSidePanelChat.onChatChanged(); } catch {}
  try { if (window.showChatContext) window.showChatContext(activeChat); } catch {}
  // A deleted chat leaves the tile grid (chat-tiles.js).
  try { if (window.laxChatTiles) window.laxChatTiles.onChatChanged(); } catch {}
}

async function removeChat(id, e) {
  closeDeleteMenu(e);
  const asked = chats.find(c => c.id === id);
  // With the server out of reach the chat is still hidden here (markDeleted).
  const r = await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => null);
  if (r && !r.ok && !onlyOnThisPage(r, asked)) {
    const reason = await refusalReason(r);
    // A message sent in a chat is saved whatever its id, so the server can list
    // one it will never delete. Kept here too, its row could never be removed.
    const hideHere = r.status === 400 && reason === 'Invalid session ID';
    alert(`Couldn't delete the chat: ${reason}${hideHere ? '. It is hidden from this sidebar only.' : ''}`);
    if (!hideHere) return;
  }
  dropChatLocally(id);
}

async function eraseChat(id, e) {
  closeDeleteMenu(e);
  if (!confirm('Erase this chat permanently?\n\nIt is deleted from this computer and your synced devices, and the agent can no longer look it up. Facts it already learned from it are kept. This cannot be undone.')) return;
  try {
    const r = await apiFetch(`/api/sessions/${encodeURIComponent(id)}/erase`, { method: 'POST' });
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      alert(body.error || `Couldn't erase the chat (HTTP ${r.status}).`);
      return;
    }
  } catch (err) { alert('Couldn\'t erase the chat: ' + (err?.message || err)); return; }
  dropChatLocally(id);
}

// Every chat on the chat side leaves the lists; each one stays in memory.
async function deleteAllChats(e) {
  if (e) e.stopPropagation();
  if (!confirm('Delete all chats from your lists?\n\nThey leave the sidebar and your phone, and the agent still remembers them. Projects\' chats, code sessions and WhatsApp/Telegram threads stay.')) return;
  try {
    const r = await apiFetch('/api/sessions', { method: 'DELETE' });
    if (!r.ok) { alert(`Couldn't delete the chats: ${await refusalReason(r)}`); return; }
  } catch (err) { alert('Couldn\'t delete the chats: ' + (err?.message || err)); return; }
  await handleChatListChanged();
}

async function renameChat(id, e) {
  e.stopPropagation();
  const asked = chats.find(c => c.id === id);
  if (!asked) return;
  const newTitle = await askText('Rename chat:', asked.title);
  if (!newTitle || newTitle === asked.title) return;
  try {
    const r = await apiFetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: newTitle }) });
    if (!r.ok && !onlyOnThisPage(r, asked)) { alert(`Couldn't rename the chat: ${await refusalReason(r)}`); return; }
  } catch (err) { alert('Couldn\'t rename the chat: ' + (err?.message || err)); return; }
  // Looked up again: a sync during the request may have replaced the object.
  const chat = chats.find(c => c.id === id);
  if (!chat) return;
  chat.title = newTitle;
  saveChats(); renderSidebar();
}

function archiveChat(id, e) {
  e.stopPropagation();
  const chat = chats.find(c => c.id === id);
  if (!chat) return;
  // Toggle: archive if unarchived, unarchive if archived.
  chat.archived = !chat.archived;
  if (chat.archived && activeChat && activeChat.id === id) activeChat = null;
  try { if (window.laxComposer) window.laxComposer.syncScope(); } catch {}
  saveChats(); renderSidebar();
  if (window.renderMessages) renderMessages();
  try { if (window.laxBrowserSessionBind) window.laxBrowserSessionBind.bindSession(activeChat ? activeChat.id : null); } catch {}
  try { if (window.laxSidePanelChat) window.laxSidePanelChat.onChatChanged(); } catch {}
  try { if (window.showChatContext) window.showChatContext(activeChat); } catch {}
}

async function exportChat(id, e) {
  e.stopPropagation();
  const chat = chats.find(c => c.id === id);
  if (!chat) return;
  if (chat._needsHydrate) {
    try { await hydrateChat(chat); } catch {}
  }
  let md = '# ' + (chat.title || 'Chat') + '\n\n';
  for (const m of (chat.messages || [])) {
    const role = m.role === 'user' ? 'You' : 'Agent';
    md += '**' + role + ':** ' + (m.content || '') + '\n\n---\n\n';
  }
  const blob = new Blob([md], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (chat.title || 'chat').replace(/[^\p{L}\p{M}\p{N}]/gu, '_') + '.md';
  a.click();
  URL.revokeObjectURL(a.href);
}
