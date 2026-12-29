// ── Chat: sendMessage (start a chat turn or inject mid-stream) ──
//
// The single entrypoint for "user pressed send." Routes through:
//   1. Mid-stream inject — turn already running, push to inject queue
//   2. WebSocket stream  — chatWs is open and pong-healthy (chat-send-ws.js)
//   3. HTTP SSE fallback — WS not connected or stale  (chat-send-http.js)
//
// Pre-flight (attachments, bubble setup, store.startTurn) lives here.
// Per-session stream state (content / toolEvents / opId / status) is held
// in ChatStreamStore (chat-stream-store.js); each dispatch path reads
// from the store rather than holding its own closure-bound buffer.
//
// External deps:
//   - apiFetch, esc, AUTH_TOKEN, API   (shared.js)
//   - activeChat, saveChats, renderSidebar, newChat (app-state.js / app-sidebar-actions.js)
//   - pendingUploads, userScrolledUp   (chat.js)
//   - ChatStreamStore                  (chat-stream-store.js)
//   - addMessageEl, _findStreamingBodyEl, renderMessages, renderUploadPreviews
//                                      (chat-render.js / chat-uploads.js)
//   - feedTTS, flushTTS, stopSpeaking, ttsSentenceBuffer (chat-voice-tts.js)
//   - detectMood                       (chat-extras.js)

// What runs before any send: a `/collab <question>` opens the collab card
// instead of sending (chat-collab.js), and a compact in progress is summarizing this
// chat, so the message waits for it and then sends with the shorter context
// (the server holds the turn the same way). False when the send is handled.
async function readyToSend() {
  if (window.laxCollab && window.laxCollab.takeCommand()) return false;
  if (window.__laxCompacting) {
    const bar = document.getElementById('context-bar');
    if (bar) bar.innerHTML = '<span class="ctx-dot yellow"></span><span class="ctx-text">Compacting context... your message sends when it finishes</span>';
    await window.__laxCompacting;
  }
  return true;
}

// A page-made id for one message, echoed by the server's acknowledgment of it.
function _newClientMessageId(prefix) {
  return (window.crypto && window.crypto.randomUUID)
    ? window.crypto.randomUUID()
    : (prefix + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8));
}

function _notSent(text) {
  if (typeof showControlErrorToast === 'function') showControlErrorToast(text);
  else console.warn('[send]', text);
}

// `opts.fromApp`: the app wrote this message (a handoff's first turn), so it is
// sent like any other but never offered back by Up/Down as the user's own.
// `opts.answer`: it is a tap on a recap's answer, named by its call
// (chat-progress.js); the server sends the agent's own words for it.
// `opts.ownerWords`: a `fromApp` message made of what the user wrote. Any other
// `fromApp` message goes out as `composedByApp`, so memory never learns it as
// something the user said. Its row keeps that as `_composedByApp`, for a resend
// (Regenerate, Retry) to say again.
// `opts.typedParts`: the message holds text the page put around what the user
// typed (a Retry's file list, a button's command); these are the typed pieces. A message with such text goes out with
// `typedParts` (none: nothing was typed), and its row keeps them as `_typedParts`;
// without the field the server takes the whole message as typed. A paste is named
// among them, as one (chat-input-history/own-words.js).
async function sendMessage(opts) {
  // What is sent, and from which chat, is taken BEFORE anything below waits
  // (a compaction, an upload): a chat switch during a wait must neither send
  // the message into the other chat nor empty the box of a newer draft. Null:
  // the box had not caught up with the open chat, and now shows its draft.
  const composer = window.laxComposer || null;
  const origin = composer ? composer.capture({ fromApp: !!(opts && opts.fromApp) }) : null;
  if (composer && !origin) return;
  if (!(await readyToSend())) return;
  if (composer && !composer.stillCurrent(origin)) return _notSent(_OVERTAKEN);
  const activeIsStreaming = !!(activeChat && ChatStreamStore.isStreaming(activeChat.id));
  // Step 4 — interject during own-turn:
  // If the active chat is currently streaming (main agent mid-tool-loop),
  // the user's new message gets injected into the running turn instead of
  // starting a new one. Backend's interjectDrainMiddleware drains the
  // queue at the start of the next iteration so the agent sees it.
  const answer = (opts && opts.answer) || null;
  const composedByApp = !!(opts && opts.fromApp && !opts.ownerWords);
  // What the box says of its text: null when the user typed all of it (own-words.js).
  const resentParts = (opts && opts.typedParts) || (origin && !composedByApp ? origin.pieces : null) || null;
  if (activeIsStreaming) return _sendInject(origin, composer, answer, composedByApp, resentParts);
  // No cross-session guard: if a DIFFERENT session is streaming (e.g. IDE
  // app-builder mid-turn while user switches to main chat), the active
  // chat can still send. Per-session via the store — a singular pointer
  // here used to block all sends whenever any session streamed.
  userScrolledUp = false;
  const input = document.getElementById('msg-input');
  const files = origin ? origin.attachments : pendingUploads;
  const text = (origin ? origin.value : input.value).trim();
  if (!text && files.length === 0) return;
  if (await _awaitUploads(files) && composer && !composer.stillCurrent(origin)) return _notSent(_OVERTAKEN);
  return _startTurn(origin, text, files, answer, composedByApp, resentParts);
}

// Wait for any in-flight uploads to finish before capturing attachments.
// Hard 8s ceiling per upload: a hung server (mid-restart) used to leave
// the promise pending forever, blocking every subsequent send. True when it
// had to wait.
async function _awaitUploads(files) {
  const inflight = files.filter(f => f._uploadPromise).map(f => f._uploadPromise);
  if (inflight.length === 0) return false;
  await Promise.race([
    Promise.all(inflight),
    new Promise(resolve => setTimeout(resolve, 8000)),
  ]);
  return true;
}

// What a message carries of its files, as sent and as kept on its row. Null
// when it has none.
function _messageAttachments(files) {
  return files.length ? files.map(f => ({
    name: f.name, size: f.size, type: f.type, isImage: f.isImage,
    url: f.url || null, dataUrl: f.dataUrl || null, localPath: f.localPath || null
  })) : null;
}

const _OVERTAKEN = "Not sent: the chat changed before the message was ready. It's still in that chat's message box.";

// A message typed while this chat's turn runs joins that turn, with its files:
// a photo sent mid-turn reaches the model beside the words (inject-drain.ts).
async function _sendInject(origin, composer, answer, composedByApp, typedParts) {
  const input = document.getElementById('msg-input');
  const files = origin ? origin.attachments : pendingUploads;
  const text = (origin ? origin.value : input.value).trim();
  if (!text && files.length === 0) return;
  if (await _awaitUploads(files) && composer && !composer.stillCurrent(origin)) return _notSent(_OVERTAKEN);
  const attachments = _messageAttachments(files);
  // Not connected: nothing goes out, so nothing leaves the box.
  if (!(chatWs && chatWs.readyState === WebSocket.OPEN)) {
    _notSent("Not sent: the connection to the agent is down. Your message is still in the box.");
    return;
  }
  // Client-generated ID so the local echo can be correlated with the
  // server's inject_queued / inject_consumed events: the first says the server
  // took it (Up/Down may recall it from then on), the second drops the
  // "queued" styling.
  const injectId = _newClientMessageId('inj');
  const injectChat = activeChat;
  if (composer) composer.begin(origin, { id: injectId, kind: 'inject', chatId: injectChat.id, text, pieces: typedParts, attachments: attachments || [], at: Date.now() });
  try {
    chatWs.send(JSON.stringify({ type: 'inject', sessionId: injectChat.id, message: text, injectId, ...(answer ? { answer } : {}), ...(composedByApp ? { composedByApp: true } : {}), ...(typedParts ? { typedParts } : {}), ...(attachments ? { attachments } : {}) }));
  } catch (e) {
    // The frame never left: the box keeps the message.
    if (composer) composer.settle(injectId);
    _notSent("Not sent: the connection to the agent is down. Your message is still in the box.");
    return;
  }
  // The inject lands INSIDE the live turn's block timeline — right under
  // everything the agent has said so far; the agent's next output opens a
  // new block beneath it. (It used to splice into chat.messages ABOVE the
  // whole live row, which pinned the user's mid-turn message above text
  // that was written before it.) promoteLiveToMessages folds consumed
  // injects into the finalized row's _blocks and re-emits still-queued
  // ones as standalone user rows for the next turn; the server's session
  // log records the consumed inject at the same point in the transcript,
  // so live view and reload agree.
  const sentAs = { ...(composedByApp ? { _composedByApp: true } : {}), ...(typedParts ? { _typedParts: typedParts } : {}) };
  const added = ChatStreamStore.addInject(activeChat.id, injectId, text, attachments, sentAs);
  if (added) {
    if (typeof rerenderLiveMessage === 'function') rerenderLiveMessage(activeChat.id);
  } else {
    // Streaming flag raced off between the check above and here — fall
    // back to a normal appended user row so the text is never dropped.
    // Recall reaches an inject through the server's acknowledgment of it
    // (history-source.js), never through this row.
    const userMessage = { role: 'user', content: text, attachments, timestamp: Date.now(), _injected: true, _injectId: injectId, _queueState: 'queued', _noRecall: true, ...sentAs };
    activeChat.messages.push(userMessage);
    if (typeof broadcastChatUserMessage === 'function') broadcastChatUserMessage(activeChat.id, userMessage);
    const painted = typeof appendMessagesInPlace === 'function'
      && appendMessagesInPlace(activeChat.messages.length - 1);
    if (!painted && typeof renderMessages === 'function') renderMessages();
    saveChats();
  }
  if (composer) composer.consume(origin);
  else { input.value = ''; input.style.height = 'auto'; pendingUploads = []; renderUploadPreviews(); }
}

// Paints the user's row and the live bubble, then hands the message to the
// WebSocket or HTTP transport. The box is emptied here, of exactly what is sent.
async function _startTurn(origin, text, files, answer, composedByApp, resentParts) {
  const composer = window.laxComposer || null;
  const input = document.getElementById('msg-input');
  // Capture attachments before clearing
  const msgAttachments = _messageAttachments(files);
  const hasImages = msgAttachments && msgAttachments.some(a => a.isImage);
  const nonImageFiles = msgAttachments ? msgAttachments.filter(a => !a.isImage) : [];
  const uploadPrefix = nonImageFiles.length
    ? pageWrittenText(`Attached files:\n${nonImageFiles.map(f => `- ${f.name} (${f.size} bytes)`).join('\n')}\n\n`)
    : (hasImages && !text ? '' : '');
  const finalText = uploadPrefix + text;
  const typedParts = resentParts || (uploadPrefix && !composedByApp ? (text ? [text] : []) : null);
  const displayText = text || '';
  if (composer) composer.consume(origin);
  else { input.value = ''; input.style.height = 'auto'; pendingUploads = []; renderUploadPreviews(); }
  if (!activeChat) newChat();
  if (activeChat.messages.length === 0) {
    const titleSrc = text || (msgAttachments ? msgAttachments[0].name : 'New Chat');
    activeChat.title = titleSrc.slice(0, 50) + (titleSrc.length > 50 ? '...' : '');
    // The model writes the chat's name now; the row holds this title back
    // until the name is typed in (chat-title-typing.js).
    if (text && typeof markChatTitlePending === 'function') markChatTitlePending(activeChat.id);
    saveChats(); renderSidebar();
  }
  const empty = document.getElementById('empty'); if (empty) empty.remove();
  const msgTime = Date.now();
  const userMsgEl = addMessageEl('user', displayText, msgAttachments, msgTime);
  const userMessage = { role: 'user', content: finalText, attachments: msgAttachments, timestamp: msgTime, ...(composedByApp ? { _composedByApp: true } : {}), ...(typedParts ? { _typedParts: typedParts } : {}) };
  // The server's acknowledgment names this id; until it does the row is not
  // recallable (composer.begin marks it, the acknowledgment clears the mark).
  const clientMessageId = _newClientMessageId('msg');
  userMessage._clientMessageId = clientMessageId;
  if (composer) composer.begin(origin, { id: clientMessageId, kind: 'chat', chatId: activeChat.id, text, pieces: resentParts, attachments: msgAttachments || [], row: userMessage, at: msgTime });
  activeChat.messages.push(userMessage);
  if (typeof broadcastChatUserMessage === 'function') broadcastChatUserMessage(activeChat.id, userMessage);
  const msgEl = addMessageEl('assistant', '');
  // Mark the placeholder as the live bubble. The in-place swap fallbacks in
  // chat-render-live.js only adopt a last .msg.assistant stamped data-live="1"
  // (so they can't clobber a finished answer or a worker bubble); this manual
  // pre-stream bubble is the legitimate case that fallback exists for, so it
  // needs the same stamp _buildLiveAssistantInto applies. Stamped here because
  // addMessageEl (chat-render.js) also builds persisted rows that must NOT be
  // adoptable.
  msgEl.dataset.live = '1';
  let bodyEl = msgEl.querySelector('.msg-body');
  bodyEl.innerHTML = thinkingHTML();
  // Reserve a viewport of room under the live bubble from the FIRST frame so
  // the prompt can sit at the top and the answer streams into the space below.
  // Without this the scrollIntoView below has nothing to scroll into, and
  // pin-bottom only lands at finalize — which is what made the view lurch when
  // a turn completed. Strip any stale pin off prior turns first so they don't
  // stack 100vh of empty space between replies.
  const _msgsEl = document.getElementById('messages');
  if (_msgsEl) _msgsEl.querySelectorAll('.msg.assistant.pin-bottom').forEach(m => m.classList.remove('pin-bottom'));
  msgEl.classList.add('pin-bottom');
  // ChatGPT-style scroll pin: anchor the user prompt to the top.
  if (userMsgEl) {
    requestAnimationFrame(() => {
      try { userMsgEl.scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch {}
    });
  }
  // Visual cue that text is still in flight so mid-turn questions like
  // "Want me to start?" don't read as final.
  try { bodyEl.classList.add('streaming'); } catch {}
  const streamSessionId = activeChat.id;
  const streamChat = activeChat;
  ChatStreamStore.startTurn(streamSessionId, streamChat.messages.length);
  stopSpeaking(); ttsSentenceBuffer = '';
  if (window.taskStartTime !== undefined) window.taskStartTime = Date.now();
  const stopBtn = document.getElementById('stop-btn');
  if (stopBtn) stopBtn.style.display = 'flex';
  // Step 4: keep send-btn ENABLED during streaming so user can type
  // interjects ("actually use blue", "also add Y"). sendMessage routes
  // through the inject path when the active chat is streaming.
  document.getElementById('send-btn').disabled = false;

  detectMood(text);

  const ctx = {
    streamSessionId,
    streamChat,
    finalText,
    msgAttachments,
    clientMessageId,
    answer,
    composedByApp,
    typedParts,
    isViewingThis: () => activeChat && activeChat.id === streamSessionId,
  };

  // WS pong-staleness check is the front-line defense against half-open
  // connections: even with readyState=OPEN, if we haven't seen a pong reply
  // since the connection opened the WS may be dead — demote to HTTP.
  //
  // Require chatWsLastPong > 0 (sentinel for "no pong yet"). Without this
  // the first send after page-load went via WS even when the connection
  // was half-open from the start — that was the 2026-05-17 fresh-install
  // chat-doesnt-work-until-Cmd-R bug.
  const wsLastPong = typeof window.chatWsLastPong === 'number' ? window.chatWsLastPong : 0;
  const wsHealthy = chatWs && chatWs.readyState === WebSocket.OPEN && wsLastPong > 0 && (Date.now() - wsLastPong < 40_000);
  if (wsHealthy) {
    _sendMessageWs(ctx);
    return;
  }
  await _sendMessageHttp(ctx);
}
