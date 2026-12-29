// ── Chat: last-turn recovery controls ("Regenerate" / "Edit & resend") ──
//
// Lets a user recover a polluted chat WITHOUT starting a new session by
// dropping the last user+assistant/tool pair and either re-running it or
// editing the last prompt back into the composer. Backed by the server
// endpoint POST /api/retract (mode:"turn").
//
// Both controls are attached ONLY to the last real assistant bubble's
// .msg-footer (chat-render.js _applyPinBottom) and are gated to NOT-streaming:
//   - a running turn would make sendMessage() re-route to mid-stream inject
//     (chat-send.js:24,30), and
//   - /api/retract returns HTTP 409 while a turn is active.
// So the controls are simply not rendered while ChatStreamStore.isStreaming().
//
// External deps (runtime globals): apiPost (shared-api.js), activeChat +
// saveChats (app-state.js), renderMessages (chat-render.js),
// ChatStreamStore (chat-stream-store.js), window.sendMessage (chat-send.js),
// userRowAttachments (chat-message-echo.js), the main upload context +
// renderUploadPreviews (chat-uploads.js), showControlErrorToast
// (chat-ws-handler.js).

// Index of the last user message in a messages[] array, or -1.
function _lastUserTurnIndex(msgs) {
  if (!Array.isArray(msgs)) return -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user') return i;
  }
  return -1;
}

// Display text for a user message — strips the "Attached files:" prefix
// exactly as chat-render.js:95 does for the rendered bubble.
function _userDisplayText(msg) {
  if (!msg) return '';
  return msg.attachments
    ? (msg.content || '').replace(/^Attached files:\n[\s\S]*?\n\n/, '')
    : (msg.content || '');
}

// The list of non-image files the app writes ahead of a message's text
// (chat-send.js _startTurn). Sending writes it again from the files attached.
const _FILE_LIST_PREFIX = /^Attached files:\n((?:- .* \(\d+ bytes\)(?:\n|$))+)(?:\n|$)/;

// What sending a user row again takes: its text without the file list, the
// files that can still be sent, and the names of those that cannot. A row read
// back from the page's cache or the server can name a file and no longer say
// where it is.
function _lastTurnToResend(row) {
  const list = _FILE_LIST_PREFIX.exec(row.content || '');
  const listed = list
    ? list[1].trimEnd().split('\n').map(l => l.replace(/^- (.*) \(\d+ bytes\)$/, '$1'))
    : [];
  const carried = (typeof userRowAttachments === 'function' ? userRowAttachments(row) : row.attachments) || [];
  const canSend = f => !!(f.url || f.dataUrl || f.localPath);
  return {
    text: list ? row.content.slice(list[0].length) : _userDisplayText(row),
    files: carried.filter(canSend).map(f => ({ ...f, _uploadPromise: null })),
    missing: carried.filter(f => !canSend(f)).map(f => f.name)
      // The list holds a name as pageWrittenText leaves it (chat-uploads.js).
      .concat(listed.filter(name => !carried.some(f => f.name === name || pageWrittenText(f.name) === name))),
  };
}

function _setWaitingFiles(files) {
  window.__uploadContexts.main.setState(files);
  renderUploadPreviews('main');
}

function _lastTurnNotice(text) {
  if (typeof showControlErrorToast === 'function') showControlErrorToast(text);
  else console.warn('[retract]', text);
}

// POST /api/retract for the active session. Returns the parsed ack
// ({ok, mode, removed, messageCount} | {ok:false, reason}). Never throws —
// a network/409/nothing-to-retract failure surfaces as a console warning and
// a falsy-ok ack the caller checks.
async function retractLastTurn(mode) {
  if (!activeChat || !activeChat.id) return { ok: false, reason: 'no-active-chat' };
  try {
    const ack = await apiPost('/api/retract', { sessionId: activeChat.id, mode });
    if (!ack || ack.ok !== true) {
      console.warn('[retract] not retracted:', ack && (ack.reason || 'unknown'));
    }
    return ack || { ok: false, reason: 'no-response' };
  } catch (e) {
    console.warn('[retract] request failed:', e && e.message);
    return { ok: false, reason: (e && e.message) || 'request-failed' };
  }
}

// Drop the last user+assistant/tool pair from the local transcript: everything
// from the last user message to the end of the array. Mirrors the server's
// mode:"turn" removal so the local view matches without a round-trip reload.
function _dropLastLocalTurn(idx) {
  if (idx < 0 || !activeChat || !Array.isArray(activeChat.messages)) return;
  activeChat.messages.splice(idx);
  if (typeof saveChats === 'function') saveChats();
  if (typeof renderMessages === 'function') renderMessages();
}

// Regenerate: retract the last turn on the server, drop it locally, then
// re-send the exact same user prompt, with its files, to run a fresh turn. A
// message that can't be sent whole is left where it is, and the user is told.
async function regenerateLastTurn() {
  if (!activeChat || typeof ChatStreamStore === 'undefined') return;
  if (ChatStreamStore.isStreaming(activeChat.id)) return; // gated: no retract mid-stream
  const idx = _lastUserTurnIndex(activeChat.messages);
  if (idx < 0) return;
  const row = activeChat.messages[idx];
  const { text, files, missing } = _lastTurnToResend(row); // grab FIRST — retract mutates
  // Words the page wrote are still the page's when sent again (chat-send.js).
  const opts = row._composedByApp ? { fromApp: true } : row._typedParts ? { typedParts: row._typedParts } : undefined;
  if (missing.length) {
    _lastTurnNotice(`Not regenerated: this message's files are no longer available here (${missing.join(', ')}). Attach them again and send the message.`);
    return;
  }
  if (!text.trim() && files.length === 0) {
    _lastTurnNotice('Not regenerated: there is nothing in the last message to send again.');
    return;
  }
  const ack = await retractLastTurn('turn');
  if (!ack || ack.ok !== true) return; // notice already surfaced by retractLastTurn
  _dropLastLocalTurn(idx);
  const input = document.getElementById('msg-input');
  if (input && typeof window.sendMessage === 'function') {
    input.value = text;
    if (files.length === 0) { window.sendMessage(opts); return; }
    // Files waiting in the box belong to the user's next message: they stay
    // out of this one. sendMessage takes its list of files before it returns.
    const waiting = window.__uploadContexts.main.getState();
    _setWaitingFiles(files);
    window.sendMessage(opts);
    if (waiting.length) _setWaitingFiles(window.__uploadContexts.main.getState().concat(waiting));
  }
}

// Edit & resend: retract the last turn, drop it locally, then put the last
// user prompt (display text, attachment prefix stripped) and its files back in
// the composer for the user to edit. Does NOT auto-send. A file that can't be
// put back is named, so the user can attach it again. What the user then sends
// from the box is theirs, whoever wrote the message it started from.
async function editResendLastTurn() {
  if (!activeChat || typeof ChatStreamStore === 'undefined') return;
  if (ChatStreamStore.isStreaming(activeChat.id)) return; // gated
  const idx = _lastUserTurnIndex(activeChat.messages);
  if (idx < 0) return;
  const { text, files, missing } = _lastTurnToResend(activeChat.messages[idx]); // grab FIRST
  // A paste in it is still one, and what the user typed is still theirs.
  const pieces = activeChat.messages[idx]._typedParts;
  if (!text.trim() && files.length === 0) {
    _lastTurnNotice(`Nothing to edit: ${missing.length ? `this message's files are no longer available here (${missing.join(', ')})` : 'the last message is empty'}.`);
    return;
  }
  const ack = await retractLastTurn('turn');
  if (!ack || ack.ok !== true) return;
  _dropLastLocalTurn(idx);
  const input = document.getElementById('msg-input');
  if (input) {
    input.value = text;
    if (window.laxOwnWords) window.laxOwnWords.putBackPieces('msg-input', pieces);
    if (files.length) _setWaitingFiles(window.__uploadContexts.main.getState().concat(files));
    if (missing.length) _lastTurnNotice(`Attach these files again before you resend: ${missing.join(', ')}.`);
    try { input.focus(); } catch {}
    // Nudge any auto-grow listener so the box sizes to the restored text.
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
  }
}

// Build + attach the last-turn action bar into a bubble's .msg-footer. Called
// only for the last real assistant bubble (chat-render.js). Renders nothing
// while streaming (controls would 409 / re-route to inject) or when there is
// no user turn to act on. Idempotent — a second call is a no-op.
function appendLastTurnControls(footerEl) {
  if (!footerEl || !activeChat) return;
  if (footerEl.querySelector('.last-turn-actions')) return; // idempotent
  if (typeof ChatStreamStore !== 'undefined'
      && ChatStreamStore.isStreaming && ChatStreamStore.isStreaming(activeChat.id)) return;
  if (_lastUserTurnIndex(activeChat.messages) < 0) return;
  // A room (rooms.js) has no one last turn to re-run: what follows the user's
  // message is several agents' answers, each a run of its own.
  if (window.laxRooms && window.laxRooms.isRoomChat(activeChat.id)) return;

  const bar = document.createElement('span');
  bar.className = 'last-turn-actions';

  const mkBtn = (label, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'last-turn-btn';
    b.textContent = label;
    b.title = title;
    b.addEventListener('click', (ev) => {
      ev.preventDefault();
      if (b.disabled) return;
      b.disabled = true;
      Promise.resolve(onClick()).finally(() => { b.disabled = false; });
    });
    return b;
  };

  bar.appendChild(mkBtn('↻ Regenerate', 'Re-run the last turn', regenerateLastTurn));
  bar.appendChild(mkBtn('✎ Edit & resend', 'Put the last message back in the composer to edit', editResendLastTurn));
  footerEl.appendChild(bar);
}

// One-time minimal styling for the action bar — reuses footer muted tone.
(function _injectLastTurnCss() {
  if (typeof document === 'undefined') return;
  const id = '_lastTurnActionsCSS';
  if (document.getElementById(id)) return;
  const s = document.createElement('style');
  s.id = id;
  s.textContent =
    '.last-turn-actions{display:inline-flex;gap:.4rem;margin-left:.6rem;vertical-align:middle}' +
    '.last-turn-btn{padding:.1rem .45rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;' +
    'background:transparent;color:var(--muted,#888);font:inherit;font-size:.68rem;cursor:pointer;opacity:.75}' +
    '.last-turn-btn:hover{opacity:1;color:var(--text,#ddd)}' +
    '.last-turn-btn:disabled{opacity:.4;cursor:default}';
  document.head.appendChild(s);
})();

// Expose entry points on window so the test harness (new Function(src)()) and
// any cross-file caller can reach them; in the browser the top-level function
// declarations are already globals, this just makes it explicit + testable.
if (typeof window !== 'undefined') {
  window.appendLastTurnControls = appendLastTurnControls;
  window.regenerateLastTurn = regenerateLastTurn;
  window.editResendLastTurn = editResendLastTurn;
  window.retractLastTurn = retractLastTurn;
}
