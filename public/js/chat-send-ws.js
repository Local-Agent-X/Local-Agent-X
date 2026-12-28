// ── Chat: WebSocket streaming dispatch ──
// Fires the chat message and waits for ChatStreamStore to flip status to
// 'done' (or 'stopping' → 'done'). Per-event rendering is owned by the
// single dispatcher in chat-ws-handler.js / chat-ws-handler-chat-events.js;
// this module only handles per-turn lifecycle: send, persist, finalize.

function _sendMessageWs(ctx) {
  const { streamSessionId, streamChat, finalText, msgAttachments, clientMessageId, answer, composedByApp, typedParts } = ctx;
  const frame = JSON.stringify({
    type: 'chat',
    sessionId: streamSessionId,
    message: finalText,
    ...(answer ? { answer } : {}),
    ...(composedByApp ? { composedByApp: true } : {}),
    ...(typedParts ? { typedParts } : {}),
    attachments: msgAttachments || [],
    projectId: streamChat.projectId || null,
    // Read by the server on a session's first message only (src/session/mode.ts).
    ...(streamChat.mode === 'code' ? { mode: 'code' } : {}),
    // Echoed in the server's message_accepted once it takes the message.
    ...(clientMessageId ? { clientMessageId } : {}),
  });
  try {
    chatWs.send(frame);
  } catch (e) {
    // The frame never left: the message goes back to its box (submissions.js).
    if (window.laxComposer && clientMessageId) window.laxComposer.settle(clientMessageId);
    throw e;
  }

  // No mid-stream save tick — the live row lives in ChatStreamStore until
  // finalize, where promoteLiveToMessages atomically splices it into
  // messages[] at the captured anchor. saveChats on `done` is the single
  // persistence point.
  const unsubscribe = ChatStreamStore.subscribe(streamSessionId, function(entry, event) {
    if (!entry || entry.status !== 'done') return;
    unsubscribe();
    // The turn ended. A message the server never said it took was refused or
    // lost: it goes back to its box instead of into Up/Down history.
    if (window.laxComposer && clientMessageId) window.laxComposer.settle(clientMessageId);
    _finalizeWsTurn(streamSessionId, streamChat);
  });
}

function _finalizeWsTurn(streamSessionId, streamChat) {
  try { if (typeof window.updateStreamUI === 'function') window.updateStreamUI(); } catch {}
  try {
    const stopBtn2 = document.getElementById('stop-btn');
    if (stopBtn2) stopBtn2.style.display = 'none';
    document.getElementById('send-btn').disabled = false;
  } catch {}
  userScrolledUp = false;

  // Promote the live row from the store into chat.messages at the anchor
  // captured at startTurn. Single persistence point — no race with a mid-
  // stream save tick because there is no save tick.
  const finalized = ChatStreamStore.promoteLiveToMessages(streamSessionId, streamChat);
  if (!finalized) {
    // Nothing to promote — either a turn that produced no output, or a
    // redundant `done` replayed by the stuck-stream watchdog after the row
    // was already finalized (promoteLiveToMessages is idempotent and now
    // returns null on the second call). Skip the persist + rebuild so we
    // don't re-paint or re-save for a no-op finalize. A turn that produced
    // nothing (a room's message, which the room's agents answer in rows of
    // their own) still left its empty live bubble on screen, thinking: then
    // the thread is painted again without it.
    const viewingEmpty = !!(activeChat && activeChat.id === streamSessionId) && !!document.querySelector('#messages .msg.assistant[data-live="1"]');
    if (viewingEmpty && typeof renderMessages === 'function') renderMessages();
    return;
  }
  streamChat.updatedAt = Date.now();
  saveChats();
  renderSidebar();
  // messages[] now holds the finalized assistant row (promoteLiveToMessages
  // just spliced it in). Swap ONLY the live bubble in place — a full
  // renderMessages() here wipes and rebuilds the entire thread, which is the
  // flash the user sees on every completed turn. Fall back to a full render
  // only if the live node can't be located.
  const viewing = !!(activeChat && activeChat.id === streamSessionId);
  if (viewing) {
    if (!finalizeLiveMessageInPlace(streamSessionId, finalized) && typeof renderMessages === 'function') {
      renderMessages();
    }
  }
  updateContextBar();
  flushTTS();
  if (typeof window.notifyTaskComplete === 'function') window.notifyTaskComplete(streamChat.title, streamChat.id);
}
