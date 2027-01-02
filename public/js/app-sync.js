// ── App Shell: Server ↔ client sync ──
// Pulls sessions/projects from the backend, reconciles with the localStorage
// snapshot in app-state.js, and lazy-hydrates full session bodies on demand.
// All reads/writes go through the shared script-scope `chats`/`projects`
// bindings declared in app-state.js.

/** The project a chat is in after a server answer `srv` asked for at `askedAt`:
 *  the server's when the chat was moved there (`filedAt`) since the last move
 *  this page knows of: by the agent, or in another window. Else this page's, or
 *  the server's when it has none here. An answer asked for before the chat was
 *  last moved here (moveChat) may still name the project it left. */
function projectAfterSync(local, srv, askedAt) {
  if (srv.filedAt > (local._filedAt || 0)) {
    local._filedAt = srv.filedAt;
    return srv.projectId;
  }
  if (local.projectId || local._movedAt >= askedAt) return local.projectId;
  return srv.projectId;
}

// Fetch chats from server (source of truth), merge with cache.
// Sidebar render only needs {id, title, updatedAt, messageCount} — full
// message bodies are fetched lazily in selectChat() on click. Eagerly
// fetching every session here used to fan-out 50+ GETs on page load,
// draining the per-token rate-limit bucket and 429ing legitimate work
// (voice session polls, WS reconnects). Pay the per-session cost only
// when the user actually opens that chat.
async function syncChatsFromServer() {
  try {
    const askedAt = Date.now();
    const res = await fetch(`${API}/api/sessions`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    if (!res.ok) return;
    const serverList = await res.json(); // [{id, title, updatedAt, messageCount, projectId}]

    const localMap = new Map(chats.map(c => [c.id, c]));
    const merged = [];
    const seen = new Set();
    const deletedIds = getDeletedIds();

    for (const srv of serverList) {
      seen.add(srv.id);
      if (deletedIds[srv.id]) {
        // Restored since this page deleted it (src/session/remove.ts restoreChatToLists).
        if (!(srv.restoredAt >= deletedIds[srv.id])) continue;
        clearDeleted(srv.id);
      }
      const local = localMap.get(srv.id);
      // Mid-stream protection: NEVER replace the local chat object while the
      // session is active — streaming OR mid-finalize (status off 'streaming'
      // but the turn isn't persisted server-side yet). Replacing it orphans the
      // streamChat closure reference in sendMessage and drops the unpersisted
      // user message. Per-session via the store so concurrent streams (main
      // chat + IDE app-builder) each protect their own object.
      const isActiveNow = !!(local && typeof window.isActive === 'function' && window.isActive(srv.id));
      if (local && (isActiveNow || local.updatedAt >= srv.updatedAt)) {
        // Local copy is at-or-newer than server — keep it but tag if we
        // know full content is bigger than what's cached, so selectChat
        // knows to hydrate on click.
        const listTruncated = local.messages && typeof srv.messageCount === 'number' && srv.messageCount > local.messages.length;
        const hasTruncated = local.messages && local.messages.some(m => m._truncated || (typeof m.content === 'string' && m.content.length >= 9_900));
        if (!isActiveNow && (listTruncated || hasTruncated || local._partial)) local._needsHydrate = true;
        local.serverBacked = true; // confirmed present on the server this sync
        // Heal a local copy that lost its projectId (older cache, or a prior
        // sync that dropped it) from the server's now-durable value. Local is
        // at-or-newer, so don't overwrite an existing local projectId.
        const projectId = projectAfterSync(local, srv, askedAt);
        if (projectId) local.projectId = projectId; else delete local.projectId;
        // The server fixed the mode on the session's first message (src/session/mode.ts).
        if (srv.mode === 'code') local.mode = 'code';
        // The title is the server's: a rename on another device lands there.
        // Not while this chat's turn runs here; the name the model writes for
        // a new chat arrives on its own frame (chat-title-typing.js).
        if (!isActiveNow && srv.title && local.title !== srv.title) local.title = srv.title;
        // The chat it was started from: the sidebar lists it under that one.
        if (srv.startedFrom && !local.startedFrom) local.startedFrom = srv.startedFrom;
        merged.push(local);
      } else {
        // Server is newer or session is server-only. Build a metadata stub —
        // selectChat will hydrate the body when the user clicks in.
        const stub = {
          id: srv.id,
          title: srv.title,
          updatedAt: srv.updatedAt,
          createdAt: srv.createdAt || (local && local.createdAt) || srv.updatedAt,
          messageCount: srv.messageCount,
          messages: (local && local.messages) || [],
          _needsHydrate: true,
          serverBacked: true, // present in the server list this sync
        };
        // No messages here, or only the part the copy before it held (app-state.js).
        if (!local || local._partial) stub._partial = true;
        // Server's projectId is now durable and authoritative; fall back to
        // the local value only for sessions saved before the backend tracked
        // it. This is the fix for the sync-drops-projectId bug that silently
        // unscoped project chats. A list older than the chat's last move is
        // not: it may name the project the chat left.
        const movedSince = !!local && local._movedAt >= askedAt;
        stub.projectId = (movedSince ? projectAfterSync(local, srv, askedAt) : srv.projectId || (local && !srv.filedAt && local.projectId)) || undefined;
        if (movedSince) stub._movedAt = local._movedAt;
        if (srv.filedAt) stub._filedAt = movedSince ? local._filedAt : srv.filedAt;
        if (srv.mode === 'code' || (local && local.mode === 'code')) stub.mode = 'code';
        if (srv.startedFrom || (local && local.startedFrom)) stub.startedFrom = srv.startedFrom || local.startedFrom;
        if (local) {
          stub.compactedAt = local.compactedAt;
          if (local.archived) stub.archived = true;
        }
        merged.push(stub);
      }
    }

    // Sessions absent from the server response. A chat the server has NEVER
    // confirmed is a genuine new local draft (created but not yet saved) — keep
    // it. But a chat we previously saw from the server that's now missing was
    // deleted server-side (or the backend was reset) — prune it instead of
    // leaving a phantom that opens empty. We only get here on a 200 with the
    // server as source of truth, so this is safe and self-healing: if the
    // session really still exists, the next sync re-adds it as a stub.
    for (const local of chats) {
      if (seen.has(local.id)) continue;
      if (local.serverBacked) continue; // orphaned — server dropped it; drop locally too
      merged.push(local);
    }

    merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    chats = merged;
    // If activeChat got replaced by a stub during the merge, swap the in-memory
    // pointer to the merged record so selectChat / renderMessages see the same
    // object that's in the chats[] array.
    if (activeChat) {
      const merged2 = chats.find(c => c.id === activeChat.id);
      if (merged2 && merged2 !== activeChat) activeChat = merged2;
    }
    saveChats();
    renderSidebar();
    // Drafts and unconfirmed messages of chats the server dropped go too.
    try { if (window.laxComposer) window.laxComposer.syncScope(); } catch {}
  } catch (e) {
    console.warn('[sync] Failed to fetch sessions from server:', e.message);
  }
}

async function syncProjectsFromServer() {
  try {
    const r = await fetch(`${API}/api/projects`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    if (!r.ok) return;
    const list = await r.json();
    if (!Array.isArray(list)) return;
    // Server returns the full Project record; the sidebar needs id + name, and
    // the code side the folder its sessions work in (sidebar-mode.js).
    const slim = list.map(p => ({ id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt, ...(p.workspace ? { workspace: p.workspace } : {}), ...(p.codeFolder ? { codeFolder: true } : {}) }));
    projects = slim.filter(p => !p.codeFolder);
    codeFolders = slim.filter(p => p.codeFolder);
    try { window.projects = projects; } catch {}
    saveProjects();
    renderSidebar();
    // Status bar's project selector reads window.projects, so re-render
    // it now that the list is fresh.
    try { if (typeof window.updateStatusBar === 'function') window.updateStatusBar(); } catch {}
  } catch { /* leave cached snapshot */ }
}

// One-shot migration from the legacy lax_projects_v1 localStorage key.
// Reads any frontend-only projects the user created before the backend
// became the source of truth, posts them to the server, then clears the
// legacy key. Runs once per install.
async function migrateLegacyLocalStorageProjects() {
  if (localStorage.getItem('lax_projects_migrated_v1') === 'done') return;
  let legacy = [];
  try { legacy = JSON.parse(localStorage.getItem('lax_projects_v1') || '[]'); } catch { legacy = []; }
  if (Array.isArray(legacy) && legacy.length > 0) {
    for (const p of legacy) {
      if (!p?.name) continue;
      try {
        await fetch(`${API}/api/projects/from-starter`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
          body: JSON.stringify({ name: p.name, description: '', agentIds: [] }),
        });
      } catch { /* one project failing shouldn't block the rest */ }
    }
  }
  try { localStorage.setItem('lax_projects_migrated_v1', 'done'); } catch {}
  try { localStorage.removeItem('lax_projects_v1'); } catch {}
  await syncProjectsFromServer();
}

async function hydrateChat(chat, opts) {
  // force:true (history_changed / retract path) bypasses the keptLocal guard
  // below so a SHRUNK server history replaces the longer local copy instead of
  // being discarded. Default (no opts) is unchanged — normal periodic/select
  // hydrates keep their local-is-authoritative behavior.
  const force = !!(opts && opts.force);
  const askedAt = Date.now();
  try {
    const res = await fetch(`${API}/api/sessions/${chat.id}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    if (!res.ok) { delete chat._needsHydrate; return; }
    const session = await res.json();
    // projectId is now server-durable: prefer the local value (may be a fresh
    // move not yet synced), fall back to the server's so a null local can't
    // wipe the binding. compactedAt stays client-only.
    session.projectId = projectAfterSync(chat, session, askedAt);
    session.compactedAt = chat.compactedAt;
    if (chat.archived) session.archived = true;
    // Don't let a stale server snapshot overwrite messages the client just
    // produced locally. A turn's user message + finalized assistant live only
    // in memory until the server persists them; a hydrate that races that
    // window returns fewer messages than we hold and would blow away the
    // in-flight turn (question vanishes, reply re-anchors to the bottom). When
    // the local copy is at-or-ahead of the fetched snapshot, keep local
    // messages and the newer timestamp.
    const localMsgs = Array.isArray(chat.messages) ? chat.messages : [];
    const serverMsgs = Array.isArray(session.messages) ? session.messages : [];
    const localAhead = (chat.updatedAt || 0) > (session.updatedAt || 0) || localMsgs.length > serverMsgs.length;
    // That holds for a copy this page has all of. One it holds only part of
    // (`_partial`, app-state.js) never stands in for the server's: a restart
    // left a long chat at the cache's last ten messages, because its time
    // there was the newer one (2026-12-25). The exception is a turn this page
    // is running on it now, whose messages the server may not have saved; the
    // fetch stays owed, and the turn's save asks for it again.
    const turnHere = typeof window.isActive === 'function' && window.isActive(chat.id);
    const keptLocal = !force && localAhead && (!chat._partial || turnHere);
    if (keptLocal) {
      delete session.messages;
      session.updatedAt = Math.max(chat.updatedAt || 0, session.updatedAt || 0);
    }
    // Mutate in place so the activeChat pointer (and any closures holding it)
    // stay valid. Replace messages, copy server fields.
    Object.assign(chat, session);
    if (keptLocal && chat._partial) chat._needsHydrate = true;
    else { delete chat._needsHydrate; delete chat._partial; }
    // A live anchor was sampled against the PRE-hydrate array. When the
    // hydrate replaced chat.messages (reload mid-turn: the user's prompt is
    // only persisted server-side at send, never saved locally, so the server
    // array is one longer and reconcileSessionSnapshot force-hydrates), the
    // stale anchor lands the live row ABOVE that prompt. Re-anchor to the end
    // of the fresh array; the streaming repaint below is already a full
    // renderMessages (_hydrateRepaintMode returns 'full' whenever streaming
    // and !keptLocal), so the live row moves to the corrected slot on this
    // same repaint.
    if (!keptLocal && typeof ChatStreamStore !== 'undefined'
        && ChatStreamStore.isStreaming(chat.id) && Array.isArray(chat.messages)) {
      ChatStreamStore.reanchorTurn(chat.id, chat.messages.length);
    }
    saveChats();
    if (activeChat && activeChat.id === chat.id && window.renderMessages) {
      const streaming = typeof ChatStreamStore !== 'undefined' && ChatStreamStore.isStreaming(chat.id);
      const mode = _hydrateRepaintMode(keptLocal, localMsgs, serverMsgs, streaming);
      // The fetch that follows opening a chat is part of opening it: the entry
      // render drew a stub (no messages, or a stale copy) and spent its "land on
      // the latest message" on that, so this repaint held the old position and
      // the chat opened at its top (2026-10-24). An entry hydrate lands at the end.
      const entry = !!(opts && opts.entry);
      if (mode === 'append') {
        if (!(typeof appendMessagesInPlace === 'function' && appendMessagesInPlace(localMsgs.length))) {
          if (entry) window._chatScrollBottomNext = true;
          renderMessages();
        } else if (entry) {
          const el = document.getElementById('messages');
          if (el) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
        }
      } else if (mode === 'full') {
        if (entry) window._chatScrollBottomNext = true;
        renderMessages();
      }
    }
  } catch (e) {
    delete chat._needsHydrate;
    throw e;
  }
}

// Cheapest correct repaint after a hydrate. The full renderMessages()
// rebuild re-parses every row — on long threads that froze the whole window
// for tens of seconds every time a periodic hydrate landed. Most hydrates
// change nothing ('skip') or only append server-persisted turns ('append');
// anything the DOM can't be trusted to already show falls back to 'full'.
function _hydrateRepaintMode(keptLocal, localMsgs, serverMsgs, streaming) {
  if (keptLocal) return 'skip'; // messages array untouched — DOM already correct
  // A streaming thread has a live synth row at the anchor; appending around
  // it risks mis-ordering, so take the rebuild (it knows about the anchor).
  if (streaming) return 'full';
  const sameRow = (a, b) => !!a && !!b && a.role === b.role && a.content === b.content
    && ((a._tools && a._tools.length) || 0) === ((b._tools && b._tools.length) || 0);
  const isExtension = serverMsgs.length >= localMsgs.length
    && localMsgs.every((m, i) => sameRow(m, serverMsgs[i]));
  if (!isExtension) return 'full';
  return serverMsgs.length === localMsgs.length ? 'skip' : 'append';
}
