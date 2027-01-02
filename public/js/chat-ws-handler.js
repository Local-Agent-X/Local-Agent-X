// ── Chat WS: top-level message dispatch ──
//
// Sole `chatWs.onmessage` handler. Per-session in-turn events are routed to
// dispatchChatStreamEvent (chat-ws-handler-chat-events.js) which drives the
// ChatStreamStore and renders DOM for the active chat. bg_op_* / worker_*
// events go to dispatchBgOpEvent. Everything else (settings_changed,
// sidebar_pins_changed, app-files-changed, agent-* legacy feed events) is
// handled inline below.
//
// Previously there were two listeners — this one plus a per-turn
// addEventListener attached by _sendMessageWs — coordinated via the
// invisible invariant `if (_liveStreams.has(sessionId)) return`. That gate
// is gone; the store + single dispatcher subsume it.

function handleChatWsMessage(e) {
  let msg;
  try { msg = JSON.parse(e.data); } catch { return; }
  try { window.laxWsDiag && window.laxWsDiag.noteFrame(msg); } catch {}
  dispatchChatWsMessage(msg);
}

function dispatchChatWsMessage(msg) {
  if (handleProcessRelayDelivery(msg, dispatchProcessRelayEvent)) return;

  if (msg.type === 'pong') {
    window.chatWsLastPong = Date.now();
    return;
  }

  if (msg.type === 'active_chats') {
    ChatStreamStore.setActiveSidebarSet(msg.sessionIds || []);
    renderSidebar();
    return;
  }

  if (msg.type === 'session_snapshot' && msg.sessionId) {
    if (window.laxSendNow) window.laxSendNow.snapshot(msg.sessionId, msg.liveOpIds);
    reconcileSessionSnapshot(msg);
    return;
  }

  if (msg.type === 'event' && msg.sessionId && msg.event) {
    dispatchChatWsEvent(msg, false);
    return;
  }

  dispatchChatWsNonEvent(msg);
}

  // Non-relay callers keep the historical best-effort behavior. Durable
  // relay uses checked=true and withholds ACK when any owned handler fails.
function dispatchChatWsEvent(msg, checked) {
    // Enforced plan mode flipped (Plan toggle echo) — mirror to the chip.
    if (msg.event.type === 'plan_mode_changed') {
      window._laxPlanMode = window._laxPlanMode || {};
      window._laxPlanMode[msg.sessionId] = !!msg.event.enforced;
      if (typeof laxOnPermissionChanged === 'function') laxOnPermissionChanged({ sessionId: msg.sessionId });
      try { if (typeof updateStatusBar === 'function') updateStatusBar(true); } catch {}
      return true;
    }
    // A learned-workflow proposal from the post-turn review. It concerns an
    // earlier turn, so it attaches to the saved row, never the stream store.
    if (msg.event.type === 'learning_notice') {
      attachLearningNotices(msg.sessionId, [msg.event]);
      return true;
    }
    // A frame from a turn that was already taken over (its op was named in a
    // later chat_op_started's `supersedes`). Drop it ahead of the store, the
    // live-bubble swap and feedTTS — the dead op's provider stream keeps
    // flushing for a beat and none of that output belongs to the turn now on
    // screen. Handled, not failed: the durable relay's ACK is correct to fire.
    if (ChatStreamStore.isSupersededFrame(msg.sessionId, msg.event)) return true;

    // Bump per-op activity from the envelope's _opId so the watchdog stays
    // honest for any event carrying canonical tags — not just the ones
    // applyEvent mutates state for. Activity is the point; there's no seq
    // to track (live envelopes never carry _seq — 2026-07-13 audit).
    if (msg._opId) {
      ChatStreamStore.bumpActivity(msg.sessionId);
    }

    // The button under a waiting message (chat-send-now.js); its answer is nobody else's.
    if (window.laxSendNow && window.laxSendNow.heard(msg.sessionId, msg.event)) return true;
    if (msg.event.type === 'send_now_result') return true;

    // Mid-turn inject lifecycle (Step 4 JARVIS). inject_queued is otherwise
    // informational — the local echo already exists tagged
    // _queueState:'queued', so nothing to do client-side. inject_consumed
    // drops the queued styling once the server actually drained it.
    // Each also answers the message this page sent under that id: from then on
    // it is history Up/Down can recall (chat-input-history/submissions.js). A
    // replay is a copy of an answer already given, never a new one.
    const replayed = { replay: !!msg._replay };
    if (msg.event.type === 'message_accepted') {
      if (window.laxComposer) window.laxComposer.accepted(msg.sessionId, msg.event.clientMessageId, replayed);
      return true;
    }
    if ((msg.event.type === 'inject_queued' || msg.event.type === 'inject_consumed') && window.laxComposer) {
      window.laxComposer.accepted(msg.sessionId, msg.event.injectId, replayed);
    }
    if (msg.event.type === 'inject_queued') return true;
    if (msg.event.type === 'inject_consumed') return handleInjectConsumed(msg);
    // The turn's user message, sent from this or another device (chat-message-echo.js).
    if (msg.event.type === 'user_message') return handleUserMessageEcho(msg);

    // Worker-pool / background-op events surface in the AGENTS sidebar
    // (not the chat thread). See chat-ws-handler-bg-ops.js.
    if (checked) {
      const bgResult = dispatchBgOpEventChecked(msg);
      if (bgResult !== null) return bgResult;
    } else if (dispatchBgOpEvent(msg)) return true;

    // In-turn chat events — store + DOM side effects for the active chat.
    if (dispatchChatStreamEvent(msg) !== true) return false;

    // If the stream just terminated for a session the user ISN'T viewing,
    // clear its sidebar marker. The server eventually re-broadcasts
    // active_chats, but the local cleanup keeps the dot honest in the
    // intervening seconds.
    if (msg.event.type === 'done' && (!activeChat || activeChat.id !== msg.sessionId)) {
      ChatStreamStore.setSidebarActive(msg.sessionId, false);
      renderSidebar();
    }
    return true;
}

// Transient toast for a server reply that refused a control this tab sent. One
// element, replaced on each message, gone after a few seconds — a notice the
// user should see later is an inbox item (notifications.js), never a toast.
// It lies over the chat box's buttons and holds nothing to click, so clicks
// pass through it, and it leaves the document once it has faded.
function showControlErrorToast(text) {
  try {
    var id = 'control-error-toast';
    var el = document.getElementById(id);
    if (!el) {
      el = document.createElement('div');
      el.id = id;
      el.setAttribute('role', 'alert');
      el.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:9998;'
        + 'background:var(--surface-2,#131325);border:1px solid var(--danger,#b14444);color:var(--text,#c8d0e0);'
        + 'padding:10px 16px;border-radius:6px;font-family:var(--font);font-size:.82rem;max-width:min(560px,90vw);'
        + 'transition:opacity .3s;pointer-events:none';
      document.body.appendChild(el);
    }
    el.textContent = String(text).slice(0, 300); // textContent, not innerHTML — never parse server text as markup
    el.style.opacity = '1';
    clearTimeout(window._controlErrorToastT);
    window._controlErrorToastT = setTimeout(function () {
      el.style.opacity = '0';
      // Same handle as the show timer: a message arriving mid-fade cancels the removal.
      window._controlErrorToastT = setTimeout(function () { el.remove(); }, 300);
    }, 4500);
  } catch (e) { console.warn('[ws error]', text, e); }
}

function dispatchChatWsNonEvent(msg) {
  // Runtime canary verdicts (e.g. the memory-write self-test): show a
  // dismissible failure banner; auto-clear it when the subsystem recovers.
  if (msg.type === 'system_health') {
    if (msg.state === 'failing' && typeof window.showHealthBanner === 'function') {
      window.showHealthBanner(msg.message || `Subsystem failing: ${msg.subsystem}`);
    } else if (msg.state === 'ok' && typeof window.hideHealthBanner === 'function') {
      window.hideHealthBanner();
    }
  }

  if (msg.type === 'settings_changed' && msg.settings) handleSettingsChanged(msg);
  // The server could not act on a control this tab sent (an agent control for
  // a run that already ended, a redirect that failed, an unknown approval).
  // It used to be dropped on the floor: the click looked like it worked.
  if (msg.type === 'error' && msg.message) showControlErrorToast(msg.message);
  // The user inbox (notifications.js): a new or changed item, or another tab
  // answered one.
  if ((msg.type === 'inbox_item' || msg.type === 'inbox_changed') && typeof handleInboxFrame === 'function') handleInboxFrame(msg);
  if (msg.type === 'learning_changed' && typeof window.refreshLearnedWorkflows === 'function') {
    window.refreshLearnedWorkflows();
  }
  if (msg.type === 'sidebar_pins_changed' && msg.pins) handleSidebarPinsChanged(msg);
  if (msg.type === 'chat_list_changed') handleChatListChanged(msg);
  // A chat's name is being written, or was (chat-title-typing.js).
  if (msg.type === 'chat_title' && msg.sessionId && typeof handleChatTitle === 'function') handleChatTitle(msg);
  // The app-wide token count, for a theme's s.tokensTotal (skin-effects.js).
  if (msg.type === 'app_tokens' && window.laxEffects) window.laxEffects.noteAppTokens(msg.total, msg.since);

  // Another socket retracted a turn (POST /api/retract): the server shrank the
  // session history and broadcast a bare {type:"history_changed", sessionId}.
  // Force a full server re-hydrate — retract SHRINKS history, so the normal
  // hydrate keptLocal guard (which keeps the longer local copy) would wrongly
  // discard server truth. The retracting client already updated from its ack;
  // if this echoes back to it, force-replacing with the (matching) server copy
  // is harmless and idempotent.
  if (msg.type === 'history_changed' && msg.sessionId) {
    try {
      const chat = (typeof chats !== 'undefined' && Array.isArray(chats)) ? chats.find(c => c.id === msg.sessionId) : null;
      if (chat && typeof hydrateChat === 'function') {
        chat._needsHydrate = true;
        hydrateChat(chat, { force: true }).catch(() => {});
      }
    } catch (e) { console.warn('[history_changed] rehydrate failed', e && e.message); }
  }

  // A chat was compacted: from the phone, or in another tab (chat-helpers.js).
  if (msg.type === 'chat_compacted' && msg.sessionId && typeof onChatCompacted === 'function') onChatCompacted(msg);

  // Projects list changed (agent created/added via project_* tools): the chat
  // sidebar's project list is read again.
  if (msg.type === 'projects_changed') {
    try { if (typeof window.syncProjectsFromServer === 'function') window.syncProjectsFromServer(); } catch {}
    try { if (window.laxProjects) window.laxProjects.changed(); } catch {}
  }

  if (msg.type === 'app-files-changed' && msg.appName) handleAppFilesChanged(msg);

  // Orchestrator children (parentAgentId set) never notify — their parent
  // reports for them. Same decision table as the chat routing (misc.js).
  if (msg.type === 'agent-complete' && msg.agentId && agentCompleteRouting(msg, activeChat ? activeChat.id : null).notify) {
    if (window.desktop) window.desktop.showNotification('Agent Finished', msg.result?.slice(0, 100) || 'Task complete',
      typeof msg.sessionId === 'string' && msg.sessionId ? msg.sessionId : (activeChat ? activeChat.id : undefined));
  }

  handleAgentFeedEvent(msg);
}

function dispatchProcessRelayEvent(msg) {
  return !!(msg && msg.type === 'event' && msg.sessionId && msg.event
    && dispatchChatWsEvent(msg, true));
}

/** A queued user row was read: it is dimmed no longer. */
function unqueueRow(chat, row, injectId) {
  if (row._queueState !== 'queued') return;
  delete row._queueState;
  if (typeof activeChat !== 'undefined' && activeChat && activeChat.id === chat.id) {
    // Un-dim the one queued bubble in place (renderMessage stamps
    // data-inject-id) — a full renderMessages() to drop one CSS class
    // rebuilt the entire thread and froze the window on long chats.
    const safeId = (window.CSS && CSS.escape) ? CSS.escape(injectId) : injectId;
    const node = document.querySelector(`#messages .msg.user[data-inject-id="${safeId}"]`);
    if (node) node.classList.remove('queued');
    else if (typeof renderMessages === 'function') renderMessages();
  }
  if (typeof saveChats === 'function') saveChats();
}

function handleInjectConsumed(msg) {
  try {
    const sid = msg.sessionId;
    const { injectId } = msg.event;
    // Row path: the message stands in the chat as a user row of its own, under
    // the id it was sent with. A queued inject becomes one when its turn ends
    // without reading it (promoteLiveToMessages), a sent message always is one.
    // Whatever turn takes it up now, that row is it: looked up before the live
    // timeline, which would draw it a second time (2026-12-28).
    const chat = (typeof chats !== 'undefined' && Array.isArray(chats)) ? chats.find(c => c.id === sid) : null;
    const row = injectId && chat && Array.isArray(chat.messages)
      ? chat.messages.find(x => x && x.role === 'user' && (x._injectId === injectId || x._clientMessageId === injectId)) : null;
    if (row) {
      unqueueRow(chat, row, injectId);
      // Without its text: nothing is drawn, the reply after it starts a new block.
      if (typeof ChatStreamStore !== 'undefined' && ChatStreamStore.consumeInject) ChatStreamStore.consumeInject(sid, injectId);
      return true;
    }
    // Live-turn path: the inject is a block inside the streaming bubble
    // (chat-stream-blocks.js). consumeInject flips its queued styling —
    // or, when the event carries the text and the block is missing (replay
    // after a mid-turn reload killed the local echo), materializes it at
    // the tail of the timeline.
    if (typeof ChatStreamStore !== 'undefined' && ChatStreamStore.consumeInject
        && ChatStreamStore.consumeInject(sid, injectId, msg.event.message)) {
      if (typeof activeChat !== 'undefined' && activeChat && activeChat.id === sid
          && typeof rerenderLiveMessage === 'function') rerenderLiveMessage(sid);
      return true;
    }
    return true;
  } catch (e) {
    console.warn('[inject_consumed] failed to clear queue state', e);
    return false;
  }
}

// Reconcile renderer-side state against the server's truth on every WS
// subscribe: plan mode, learning notices, and chat messages missing.
// (Worker cards stuck on "working" are workers_snapshot's to end:
// reconcileAgentFeeds in chat-agent-feeds.js, see below.)
//   Chat messages missing — selectChat lazy-hydrates on click, but a user
//      sitting on the chat at WS-(re)connect time never triggers selectChat
//      and stays on the stale localStorage copy. Force a hydrate when
//      server's count exceeds local.
function reconcileSessionSnapshot(msg) {
  try {
    const sessionId = msg.sessionId;

    // Server is source of truth for enforced plan mode — reconcile on every
    // (re)connect so the chip survives page reloads and server restarts.
    if (typeof msg.planMode === 'boolean') {
      window._laxPlanMode = window._laxPlanMode || {};
      window._laxPlanMode[sessionId] = msg.planMode;
      // What changed while this page was not connected.
      if (typeof laxOnPermissionChanged === 'function') laxOnPermissionChanged({ sessionId });
      try { if (typeof updateStatusBar === 'function') updateStatusBar(true); } catch {}
    }

    if (Array.isArray(msg.learningNotices) && msg.learningNotices.length) {
      attachLearningNotices(sessionId, msg.learningNotices);
    }

    // Which worker cards are still running is not decided here. liveOpIds is
    // this chat's canonical ops only: a build orchestrator and a named agent
    // (keyed by its agent id) are never in it, so marking every other card
    // "done" ended running builds and workers on every chat open (label-check,
    // 2026-11-23: its orchestrator and a chunk worker read "Completed" while
    // they worked). The whole live set comes in workers_snapshot on every
    // connect, and reconcileAgentFeeds (chat-agent-feeds.js) is the one judge.

    if (typeof chats !== 'undefined' && Array.isArray(chats) && typeof msg.messageCount === 'number') {
      const chat = chats.find(c => c.id === sessionId);
      if (chat) {
        const localCount = (chat.messages || []).length;
        if (msg.messageCount > localCount) {
          chat._needsHydrate = true;
          if (typeof hydrateChat === 'function') hydrateChat(chat).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn('[session_snapshot] reconcile failed', err);
  }
}
