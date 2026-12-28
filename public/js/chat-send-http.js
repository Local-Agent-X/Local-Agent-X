// ── Chat: HTTP SSE streaming dispatch ──
// Mirrors the WS path: each SSE event is funnelled through
// dispatchChatStreamEvent so per-session state lives in ChatStreamStore
// (same as the WS dispatcher). The reader loop owns its own retry and its
// own finalize — SSE has no terminal `done` event; end-of-stream IS the
// signal, so we synthesize the done via store.endTurn.

// The server's word that it took the message this page sent: recorded by its
// id, and not passed on as a stream event (chat-input-history/submissions.js).
function _takeHttpAcceptance(sessionId, event) {
  if (!event || event.type !== 'message_accepted') return false;
  if (window.laxComposer) window.laxComposer.accepted(sessionId, event.clientMessageId, {});
  return true;
}

async function _sendMessageHttp(ctx) {
  const { streamSessionId, streamChat, finalText, msgAttachments, clientMessageId, answer, composedByApp, typedParts } = ctx;
  try {
    const res = await fetch(`${API}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ message: finalText, ...(answer ? { answer } : {}), ...(composedByApp ? { composedByApp: true } : {}), ...(typedParts ? { typedParts } : {}), sessionId: streamSessionId, attachments: msgAttachments || [], projectId: streamChat.projectId || null, ...(streamChat.mode === 'code' ? { mode: 'code' } : {}), ...(clientMessageId ? { clientMessageId } : {}) }),
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    // No mid-stream save tick — the live row lives in ChatStreamStore until
    // _finalizeHttpTurn promotes it into messages[]. The store accumulates
    // content + toolEvents as events arrive; that's the single source of
    // truth during the turn.
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n'); buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        try {
          const event = JSON.parse(line.slice(6));
          if (_takeHttpAcceptance(streamSessionId, event)) continue;
          dispatchChatStreamEvent({ sessionId: streamSessionId, event });
        } catch {}
      }
    }
    userScrolledUp = false;
  } catch (e) {
    await _retryHttpStream(ctx, e);
  }
  _finalizeHttpTurn(ctx, streamSessionId, streamChat);
}

async function _retryHttpStream(ctx, originalErr) {
  const { streamSessionId, streamChat, finalText, msgAttachments, clientMessageId, answer, composedByApp, typedParts } = ctx;
  const entry = ChatStreamStore.get(streamSessionId);
  const hasContent = !!(entry && entry.content);
  const isNetworkErr = originalErr.message && (originalErr.message.includes('network') || originalErr.message.includes('Failed to fetch') || originalErr.message.includes('CONNECTION'));
  if (hasContent || !isNetworkErr) {
    const bodyEl = ctx.isViewingThis() ? _findStreamingBodyEl(streamSessionId) : null;
    if (bodyEl) showRetryError(bodyEl, finalText, originalErr.message);
    return;
  }
  let retrySuccess = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const bodyEl = ctx.isViewingThis() ? _findStreamingBodyEl(streamSessionId) : null;
      if (bodyEl) bodyEl.innerHTML = thinkingHTML();
      await new Promise(r => setTimeout(r, attempt * 2000));
      const res2 = await fetch(`${API}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        // Same id as the first try: a retry the server takes is acknowledged once.
        body: JSON.stringify({ message: finalText, ...(answer ? { answer } : {}), ...(composedByApp ? { composedByApp: true } : {}), ...(typedParts ? { typedParts } : {}), sessionId: streamSessionId, attachments: msgAttachments || [], projectId: streamChat.projectId || null, ...(clientMessageId ? { clientMessageId } : {}) }),
      });
      const reader2 = res2.body.getReader();
      const decoder2 = new TextDecoder();
      let buffer2 = '';
      while (true) {
        const { done, value } = await reader2.read();
        if (done) break;
        buffer2 += decoder2.decode(value, { stream: true });
        const lines = buffer2.split('\n'); buffer2 = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          try {
            const event = JSON.parse(line.slice(6));
            if (_takeHttpAcceptance(streamSessionId, event)) continue;
            dispatchChatStreamEvent({ sessionId: streamSessionId, event });
          } catch {}
        }
      }
      // _finalizeHttpTurn handles promote + saveChats — don't double-write.
      retrySuccess = true;
      break;
    } catch { /* retry */ }
  }
  if (!retrySuccess) {
    const bodyEl = ctx.isViewingThis() ? _findStreamingBodyEl(streamSessionId) : null;
    if (bodyEl) showRetryError(bodyEl, finalText, originalErr.message);
  }
}

function _finalizeHttpTurn(ctx, streamSessionId, streamChat) {
  // Synthesize the terminal done — SSE doesn't send one; end-of-stream is
  // the signal. Drives subscribers + flips status so isStreaming flips false.
  // Must run BEFORE promoteLiveToMessages because the promote clears the
  // anchor; nothing reads status here but isStreaming is gated on it for
  // the next renderMessages call.
  ChatStreamStore.endTurn(streamSessionId, null);
  // The stream closed. A message the server never said it took was refused or
  // lost: it goes back to its box instead of into Up/Down history.
  if (window.laxComposer && ctx.clientMessageId) window.laxComposer.settle(ctx.clientMessageId);

  const finalized = ChatStreamStore.promoteLiveToMessages(streamSessionId, streamChat);
  if (finalized) {
    streamChat.updatedAt = Date.now();
    saveChats();
    renderSidebar();
  }

  flushTTS();
  if (typeof window.notifyTaskComplete === 'function') window.notifyTaskComplete(streamChat.title, streamChat.id);
  try { if (typeof window.updateStreamUI === 'function') window.updateStreamUI(); } catch {}
  try {
    const stopBtn2 = document.getElementById('stop-btn');
    if (stopBtn2) stopBtn2.style.display = 'none';
    document.getElementById('send-btn').disabled = false;
    if (ctx.isViewingThis()) {
      // In-place finalize to avoid the full-thread rebuild flash; fall back to
      // a full render when there's no live node (or nothing was streamed).
      if (!(finalized && finalizeLiveMessageInPlace(streamSessionId, finalized))) {
        renderMessages();
      }
      // Do NOT hydrate here. hydrateChat does Object.assign(chat, serverSession)
      // which overwrites in-flight / recently-typed local messages the server
      // hasn't persisted yet — observed dropping 2 messages mid-conversation.
      // The store + activeChat.messages already hold the truth. Mirrors the
      // WS-path fix.
    }
    updateContextBar();
  } catch (renderErr) { console.error('[chat] finalize render error:', renderErr); }
}
