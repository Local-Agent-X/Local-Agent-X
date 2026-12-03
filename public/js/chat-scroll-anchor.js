// ── Chat: hold the reader's place when the transcript changes size ──
//
// Opening a side panel (an agent, the browser, the terminal) narrows #messages.
// The text re-wraps taller, scrollTop stays put, and the spot the reader was on
// slides up out of view. Hiding the transcript and showing it again (the
// browser workspace does that) loses scrollTop altogether.
//
// So: on every scroll, remember what the reader is looking at, and when the
// scroller's size changes, put that back:
//   - parked at the tail (content bottom within reach of the fold): the newest
//     line stays where it was on screen;
//   - anywhere else: the first visible row keeps its offset from the top, and
//     if the whole tail was on screen before, it is kept on screen after.
// Scroll events that arrive between a resize and its observer callback (the
// browser clamping scrollTop) describe the new layout, not what the reader
// chose, so they never overwrite the remembered place.

const _CHAT_ANCHOR_TAIL_REACH = 80; // px, matches the jump-to-bottom threshold

function _chatContentDist(el) {
  return (typeof _distFromContentBottom === 'function')
    ? _distFromContentBottom(el)
    : el.scrollHeight - el.scrollTop - el.clientHeight;
}

function _firstVisibleRow(el) {
  const top = el.getBoundingClientRect().top;
  for (const child of el.children) {
    const rects = child.getClientRects();
    if (rects.length && child.getBoundingClientRect().bottom > top) return child;
  }
  return null;
}

function _snapshotChatPlace(el) {
  const dist = _chatContentDist(el);
  const row = _firstVisibleRow(el);
  return {
    w: el.clientWidth,
    h: el.clientHeight,
    dist,
    atTail: dist > 0 && dist <= _CHAT_ANCHOR_TAIL_REACH,
    row,
    rowOffset: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : 0,
  };
}

function _restoreChatPlace(el, snap) {
  if (snap.atTail) {
    el.scrollTop += _chatContentDist(el) - snap.dist;
    return;
  }
  if (!snap.row || !el.contains(snap.row) || !snap.row.getClientRects().length) return;
  const offset = snap.row.getBoundingClientRect().top - el.getBoundingClientRect().top;
  el.scrollTop += offset - snap.rowOffset;
  // The whole tail was on screen; re-wrapping may have pushed it below the fold.
  if (snap.dist <= 0) {
    const dist = _chatContentDist(el);
    if (dist > 0) el.scrollTop += dist;
  }
}

function _initChatScrollAnchor(el) {
  let snap = null;
  // Set while the transcript is hidden: showing it again comes back at the
  // same size but with scrollTop reset, so it needs restoring regardless.
  let wasHidden = false;
  const visible = () => el.clientHeight > 0 && el.clientWidth > 0;
  const resized = () => wasHidden || (snap && (el.clientWidth !== snap.w || el.clientHeight !== snap.h));
  const take = () => { if (visible()) snap = _snapshotChatPlace(el); };
  el.addEventListener('scroll', () => {
    if (!visible() || resized()) return;
    take();
  }, { passive: true });
  const onResize = () => {
    if (!visible()) { wasHidden = true; return; }
    if (snap && resized()) {
      _restoreChatPlace(el, snap);
      if (typeof window._syncScrollBottomBtn === 'function') window._syncScrollBottomBtn();
    }
    wasHidden = false;
    take();
  };
  if (typeof ResizeObserver === 'function') new ResizeObserver(onResize).observe(el);
  return { take, onResize };
}

(function bootChatScrollAnchor() {
  const el = document.getElementById('messages');
  if (!el) { document.addEventListener('DOMContentLoaded', bootChatScrollAnchor, { once: true }); return; }
  _initChatScrollAnchor(el);
})();
