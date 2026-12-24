// ── App IDE — runtime error pipe (the shell's half) ──
// Surfaces the preview's uncaught errors, unhandled promise rejections, and
// console.error as red chat bubbles, and prepends a fresh-since-last-turn
// summary to the next user message so the agent sees what's broken instead of
// being told "Done" while the app is throwing.
//
// The preview is on the agent origin, so the capture runs in the page itself
// (apps-error-pipe-core.js + apps-ide-frame-bridge.js, injected by the server)
// and arrives here by postMessage. Only messages that pass
// ideMessageFromPreview (apps-ide-picker.js) are taken.

// Buffer of unread errors keyed by a hash of {message, source, line, col}.
// Each entry: { key, kind, message, stack, source, line, col, count, ts, el }
// `el` points at the rendered chat bubble so repeats can bump its count badge
// instead of appending a new bubble.
const _ideErrorBuffer = new Map();
// Short window in which an identical error collapses into one bubble rather
// than spawning a new one. After this elapses we let a new bubble appear so
// the user can tell a fresh failure happened.
const _IDE_ERROR_DEDUP_MS = 60_000;

// The page is agent-written and can post any report it likes, and its text ends
// up in front of the user's own words. So every field is bounded here, once,
// before it is shown, buffered or forwarded.
const _IDE_ERROR_MAX_ENTRIES = 20;
const _IDE_ERROR_MAX_MESSAGE = 500;
const _IDE_ERROR_MAX_SOURCE = 120;
const _IDE_ERROR_MAX_STACK = 4000;
const _IDE_ERROR_KINDS = ['error', 'rejection', 'console', 'csp', 'resource', 'blank'];
const _IDE_ERROR_UNREADABLE = '(unreadable error message)';
const _IDE_UNKNOWN_SOURCE = '[unknown source]';

// Reports that found the buffer full: counted, not listed.
let _ideErrorOverflow = 0;
// The app and session the buffer was filled for, and a comment node left in the
// chat while it holds anything. Opening an app and Fresh Chat both wipe the
// chat, so a missing node means the buffer belongs to a chat that is gone (a
// Fresh Chat keeps the session id, so the ids alone cannot tell).
let _ideErrorOwner = '';
let _ideErrorChatMark = null;

function _ideOpenAppKey() {
  if (typeof _ideAppId === 'undefined' || !_ideAppId) return '';
  return _ideAppId + '\n' + (_ideSessionId || '');
}

function _ideClearErrors() {
  _ideErrorBuffer.clear();
  _ideErrorOverflow = 0;
  if (_ideErrorChatMark) _ideErrorChatMark.remove();
  _ideErrorChatMark = null;
}

// Drop whatever was reported for another app or a wiped chat. Runs before every
// report and drain. False when no app is open: nothing may be buffered then.
function _ideClaimErrorBuffer() {
  const owner = _ideOpenAppKey();
  const msgs = document.getElementById('ide-chat-messages');
  const gone = (node) => !!node && !(msgs && msgs.contains(node));
  if (owner !== _ideErrorOwner || gone(_ideErrorChatMark)) _ideClearErrors();
  _ideErrorOwner = owner;
  for (const [key, entry] of _ideErrorBuffer) {
    if (gone(entry.el)) _ideErrorBuffer.delete(key);
  }
  return owner !== '';
}

function _ideMarkErrorChat() {
  const msgs = document.getElementById('ide-chat-messages');
  if (_ideErrorChatMark || !msgs) return;
  _ideErrorChatMark = msgs.ownerDocument.createComment('unread preview errors');
  msgs.appendChild(_ideErrorChatMark);
}

// `text` cut to `max` characters, never through the middle of a surrogate pair.
function _ideCut(text, max) {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
}

// Page text as one line of at most `max` characters, ending in "…" when cut.
// Line breaks, control, format and lone-surrogate characters become spaces.
function _ideOneLine(text, max) {
  const head = text.trim();
  const near = _ideCut(head, max * 4); // keeps the pattern off megabytes of text
  const line = near.replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ').trim();
  if (line.length <= max && near.length === head.length) return line;
  return _ideCut(line, max - 1) + '…';
}

function _ideErrorMessage(raw) {
  const line = _ideOneLine(typeof raw === 'string' ? raw : String(raw || 'Unknown error'), _IDE_ERROR_MAX_MESSAGE);
  // Fillers and blanks that are not control or format characters draw nothing either.
  const visible = line.replace(/[\s\p{Default_Ignorable_Code_Point}\u2800]/gu, '');
  return visible && visible !== '…' ? line : _IDE_ERROR_UNREADABLE;
}

// Square brackets and their look-alikes that NFKC does not turn into [ or ].
const _IDE_OPEN_BRACKETS = /[[⁅⌈⌊⎡⎢⎣⎴❲⟦⟬⦋⦍⦏⦗⸢⸤⹕⹗⹙⹛「『【〔〖〘〚]/gu;
const _IDE_CLOSE_BRACKETS = /[\]⁆⌉⌋⎤⎥⎦⎵❳⟧⟭⦌⦎⦐⦘⸣⸥⹖⹘⹚⹜」』】〕〗〙〛]/gu;

// Page text for the agent's prefix, where [square brackets] mark what the shell
// itself says ("[User message:]"). NFKC first: it folds the presentation forms
// (﹇, ［, ︹ …) to the characters listed above. It can also lengthen the text.
function _idePrefixText(text, max) {
  const plain = text.normalize('NFKC').replace(_IDE_OPEN_BRACKETS, '(').replace(_IDE_CLOSE_BRACKETS, ')');
  return _ideOneLine(plain, max);
}

window.addEventListener('message', (e) => {
  if (!ideMessageFromPreview(e)) return;
  const d = e.data;
  if (!d || d.type !== 'lax-ide-runtime-error') return;
  _ideHandleRuntimeError(d);
});

function _ideHandleRuntimeError(d) {
  if (!_ideClaimErrorBuffer()) return;
  const message = _ideErrorMessage(d.message);
  const source = _ideNormalizeSource(d.source);
  const line = Number.isFinite(d.line) ? d.line : 0;
  const col = Number.isFinite(d.col) ? d.col : 0;
  const kind = _IDE_ERROR_KINDS.includes(d.kind) ? d.kind : 'error';
  const stack = typeof d.stack === 'string' ? _ideCut(d.stack, _IDE_ERROR_MAX_STACK) : '';
  const key = kind + '|' + message + '|' + source + '|' + line + '|' + col;
  const now = Date.now();
  const prev = _ideErrorBuffer.get(key);
  if (prev && (now - prev.ts) < _IDE_ERROR_DEDUP_MS) {
    prev.count += 1;
    prev.ts = now;
    _ideUpdateErrorBubbleCount(prev);
    // Server-side render-verify gate also needs the repeat — without
    // pushing again, a real second occurrence within the dedup window
    // gets dropped from the gate's view of the world. The client buffer
    // dedups visually; the server treats each push as a fresh signal.
    _ideForwardRuntimeErrorToServer(kind, message, source, line, col, stack);
    return;
  }
  _ideMarkErrorChat();
  if (!prev && _ideErrorBuffer.size >= _IDE_ERROR_MAX_ENTRIES) {
    _ideErrorOverflow += 1;
    // The render check still has to see it.
    _ideForwardRuntimeErrorToServer(kind, message, source, line, col, stack);
    return;
  }
  // The same error again after the window: its new bubble replaces the old one.
  if (prev && prev.el) prev.el.remove();
  const entry = {
    key, kind, message,
    stack, source, line, col,
    count: 1, ts: now, el: null,
    sentToServer: false,
  };
  _ideErrorBuffer.set(key, entry);
  entry.el = _ideRenderErrorBubble(entry);
  _ideForwardRuntimeErrorToServer(kind, message, source, line, col, stack);
  entry.sentToServer = true;
}

// Push the error into the per-op server-side render-verify buffer so the
// canonical loop's post-turn gate can see it and force the agent to fix
// it. Best-effort — if the WS isn't open or the session isn't set we
// silently skip (the visual bubble + next-message prefix path still
// works as the user-driven fallback).
function _ideForwardRuntimeErrorToServer(kind, message, source, line, col, stack) {
  try {
    const ws = window.chatWs;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (typeof _ideSessionId === 'undefined' || !_ideSessionId) return;
    ws.send(JSON.stringify({
      type: 'ide_runtime_error',
      sessionId: _ideSessionId,
      kind, message, source, line, col,
      stack: stack || '',
      ts: Date.now(),
    }));
  } catch {}
}

function _ideNormalizeSource(src) {
  if (!src || typeof src !== 'string') return _IDE_UNKNOWN_SOURCE;
  // Drop the cache-busting query the preview reload appends so repeats dedup
  const q = src.indexOf('?');
  const clean = q >= 0 ? src.slice(0, q) : src;
  // Just the filename — full http://127.0.0.1:PORT/apps/ID/foo.js paths are
  // noise in the bubble. Agent gets the original source string anyway.
  const slash = clean.lastIndexOf('/');
  const name = slash >= 0 ? clean.slice(slash + 1) : clean;
  return _ideOneLine(name, _IDE_ERROR_MAX_SOURCE) || _IDE_UNKNOWN_SOURCE;
}

function _ideRenderErrorBubble(entry) {
  const msgs = document.getElementById('ide-chat-messages');
  if (!msgs) return null;
  const el = document.createElement('div');
  el.className = 'ide-msg ide-runtime-error';
  el.innerHTML = _ideErrorBubbleHTML(entry);
  // Click the header to expand/collapse the stack
  el.addEventListener('click', (ev) => {
    if (ev.target && ev.target.classList && ev.target.classList.contains('ide-err-clear')) return;
    el.classList.toggle('open');
  });
  const clearBtn = el.querySelector('.ide-err-clear');
  if (clearBtn) clearBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    _ideErrorBuffer.delete(entry.key);
    if (el.parentNode) el.parentNode.removeChild(el);
  });
  msgs.appendChild(el);
  msgs.scrollTop = msgs.scrollHeight;
  return el;
}

function _ideUpdateErrorBubbleCount(entry) {
  if (!entry.el) return;
  const badge = entry.el.querySelector('.ide-err-count');
  if (!badge) return;
  badge.textContent = '×' + entry.count;
  badge.style.display = '';
}

function _ideErrorBubbleHTML(entry) {
  const label = entry.kind === 'rejection' ? 'Unhandled rejection'
              : entry.kind === 'console' ? 'console.error'
              : entry.kind === 'csp' ? 'CSP violation'
              : entry.kind === 'resource' ? 'Resource error'
              : entry.kind === 'blank' ? 'Empty render'
              : 'Runtime error';
  const where = entry.source + (entry.line ? (':' + entry.line + (entry.col ? ':' + entry.col : '')) : '');
  const countHidden = entry.count > 1 ? '' : 'display:none';
  const stack = entry.stack ? _ideEscapeHTML(entry.stack) : '';
  return (
    '<div class="ide-err-head">' +
      '<span class="ide-err-label">' + label + '</span>' +
      '<span class="ide-err-count" style="' + countHidden + '">×' + entry.count + '</span>' +
      '<button class="ide-err-clear" title="Dismiss" type="button">&times;</button>' +
    '</div>' +
    '<div class="ide-err-msg">' + _ideEscapeHTML(entry.message) + '</div>' +
    '<div class="ide-err-where">' + _ideEscapeHTML(where) + '</div>' +
    (stack ? '<pre class="ide-err-stack">' + stack + '</pre>' : '')
  );
}

function _ideEscapeHTML(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Called from sendIdeChatMessage just before ideSendToAgent. Returns a
// prefix block describing every buffered error and clears the buffer so the
// model only sees each error once. Empty string when there's nothing to say.
function ideDrainErrorsForAgent() {
  if (!_ideClaimErrorBuffer()) return '';
  if (_ideErrorBuffer.size === 0 && _ideErrorOverflow === 0) return '';
  const lines = [];
  for (const e of _ideErrorBuffer.values()) {
    const source = e.source === _IDE_UNKNOWN_SOURCE ? e.source : _idePrefixText(e.source, _IDE_ERROR_MAX_SOURCE);
    const where = source + (e.line ? (':' + e.line + (e.col ? ':' + e.col : '')) : '');
    const tag = e.kind === 'rejection' ? 'UnhandledRejection'
              : e.kind === 'console' ? 'console.error'
              : 'Error';
    const mult = e.count > 1 ? ' (×' + e.count + ')' : '';
    lines.push('- [' + tag + mult + '] ' + _idePrefixText(e.message, _IDE_ERROR_MAX_MESSAGE) + ' at ' + where);
  }
  if (_ideErrorOverflow > 0) {
    lines.push('- and ' + _ideErrorOverflow + ' more error report' + (_ideErrorOverflow === 1 ? '' : 's') + ' not listed');
  }
  _ideClearErrors();
  return '[Runtime errors observed in the preview since your last turn:]\n' +
         lines.join('\n') +
         '\n\n[User message:] ';
}

window.ideDrainErrorsForAgent = ideDrainErrorsForAgent;
