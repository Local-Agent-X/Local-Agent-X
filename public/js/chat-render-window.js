// ── Chat: Render windowing (entry tail-window + lazy earlier-history) ──
//
// Entry renders of long threads used to build every row — markdown parse +
// syntax highlight per message — which hitched the renderer for seconds on
// chat switch. renderMessages now paints only the tail window;
// a sentinel at the top of the thread loads earlier chunks in place (click,
// or scrolling near the top) with the scroll position preserved.
//
// Window state is chat._renderWindowStart — the messages[] index of the first
// rendered row. Entry renders reset it to the tail; in-place rebuilds keep it
// so expanded history survives a mid-read repaint.
//
// External deps (call time): activeChat (app-state.js), renderMessage /
// _applyPinBottom (chat-render.js — loads after this file; all refs resolve
// at call time).

// A window holds at most this many messages, and at most this many drawn
// pieces: a reply is one message however long it is, so counted by messages
// alone an 89-message chat of agent turns was drawn whole (2026-12-31).
const CHAT_WINDOW_SIZE = 80;
const CHAT_WINDOW_PIECES = 240;
// The newest prompt and its reply are always drawn together.
const CHAT_WINDOW_MIN = 2;

// Rows drawn together: a rebuild, or a chunk of earlier history. A row that
// arrives alone is pinned, faded in and scrolled to (addMessageEl), and each of
// those reads the page's layout; done per row, loading one chunk of a long chat
// measured the whole thread once for every row in it, 0.8 s of the reader's
// scroll (2026-12-31). The caller does all of it once, when the rows are in.
let _rowsInBulk = false;
function drawRowsInBulk(draw) {
  const outer = _rowsInBulk;
  _rowsInBulk = true;
  try { draw(); } finally { _rowsInBulk = outer; }
}
function rowsAreInBulk() { return _rowsInBulk; }

// What a message puts on the page: itself, and each stretch of a reply's text
// or mid-turn message, which has its own line of calls.
function _piecesOf(msg) {
  return 1 + ((msg && msg._blocks) || []).filter((b) => b && b.type !== 'reasoning').length;
}

// Where the window that ends before messages[end] starts.
function _windowStartBefore(messages, end) {
  let start = end;
  let pieces = 0;
  while (start > 0 && end - start < CHAT_WINDOW_SIZE) {
    pieces += _piecesOf(messages[start - 1]);
    if (pieces > CHAT_WINDOW_PIECES && end - start >= CHAT_WINDOW_MIN) break;
    start--;
  }
  return start;
}

// Compute + persist the window start for this render. anchor is the live
// streaming row's index (-1 when not streaming); the window must always
// include it so the renderMessages loop can synthesize the live row.
function _resolveWindowStart(chat, isEntry, anchor) {
  const total = chat.messages.length;
  let start = (isEntry || typeof chat._renderWindowStart !== 'number')
    ? _windowStartBefore(chat.messages, total)
    : Math.max(0, Math.min(chat._renderWindowStart, total));
  if (anchor >= 0 && anchor < start) start = anchor;
  chat._renderWindowStart = start;
  return start;
}

// Top-of-thread affordance for the hidden rows. Appended by renderMessages
// BEFORE the message loop, so it sits above the first rendered row.
function _appendEarlierSentinel(el, chat) {
  const hidden = chat._renderWindowStart || 0;
  if (hidden <= 0) return;
  const div = document.createElement('div');
  div.id = 'earlier-sentinel';
  div.style.cssText = 'text-align:center;padding:10px;font-family:var(--mono);font-size:.72rem;color:var(--muted);cursor:pointer;border-bottom:1px dashed var(--border);margin-bottom:12px';
  div.textContent = `↑ Show ${hidden} earlier message${hidden === 1 ? '' : 's'}`;
  div.onclick = () => loadEarlierMessages();
  el.appendChild(div);
  _installEarlierScrollHook(el);
}

// Scrolling near the top loads the next chunk without needing the click.
// Installed once; #messages is never replaced, only its children.
let _earlierScrollHooked = false;
function _installEarlierScrollHook(el) {
  if (_earlierScrollHooked) return;
  _earlierScrollHooked = true;
  el.addEventListener('scroll', () => {
    if (el.scrollTop < 200 && document.getElementById('earlier-sentinel')) loadEarlierMessages();
  }, { passive: true });
}

let _loadingEarlier = false;
function loadEarlierMessages() {
  if (_loadingEarlier) return;
  const el = document.getElementById('messages');
  if (!el || !activeChat || !Array.isArray(activeChat.messages)) return;
  const start = activeChat._renderWindowStart || 0;
  if (start <= 0) return;
  _loadingEarlier = true;
  try {
    const newStart = _windowStartBefore(activeChat.messages, start);
    const sentinel = document.getElementById('earlier-sentinel');
    // First rendered row — the prepend target. renderMessage appends to
    // #messages, so each new node is relocated up here in order.
    const anchorNode = sentinel ? sentinel.nextSibling : el.firstChild;
    const prevHeight = el.scrollHeight;
    const prevTop = el.scrollTop;
    drawRowsInBulk(() => {
      for (let i = newStart; i < start; i++) {
        const node = renderMessage(activeChat.messages[i], {});
        if (node && anchorNode) el.insertBefore(node, anchorNode);
      }
    });
    activeChat._renderWindowStart = newStart;
    // From final DOM order, so the true last reply keeps the pin.
    _applyPinBottom(el);
    // Keep the reader anchored on the row they were looking at.
    el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
    if (newStart <= 0) {
      if (sentinel) sentinel.remove();
    } else if (sentinel) {
      sentinel.textContent = `↑ Show ${newStart} earlier message${newStart === 1 ? '' : 's'}`;
    }
  } finally {
    _loadingEarlier = false;
  }
}
