// Is the caret on the first (or last) visual row of a <textarea>?
//
// A long logical line wraps onto several rows; Up/Down move the caret between
// those rows natively, and history recall must wait until the caret is on the
// top row (Up) or the bottom row (Down). The browser does not expose rows, so
// this lays the text out in a hidden copy of the box (same width, font,
// padding and wrapping) and compares the vertical position of the text from
// the caret onward with that of the text's start or end.
//
// Integration code (not part of the frozen baseline).

const COPIED = [
  'boxSizing', 'width', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderStyle',
  'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'lineHeight', 'fontFamily',
  'fontFeatureSettings', 'fontKerning', 'textAlign', 'textTransform', 'textIndent', 'letterSpacing',
  'wordSpacing', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap', 'direction',
];

// Zero-width, so marking the end of the text never adds a row of its own.
const END_MARK = '​';

export function createCaretRowProbe(textarea, doc = textarea.ownerDocument) {
  let mirror = null;

  function layOut() {
    if (!mirror) {
      mirror = doc.createElement('div');
      mirror.setAttribute('aria-hidden', 'true');
      doc.body.appendChild(mirror);
    }
    const css = doc.defaultView.getComputedStyle(textarea);
    for (const prop of COPIED) mirror.style[prop] = css[prop];
    // The content box the text wraps in: the textarea's width without its
    // scrollbar (clientWidth excludes it and the borders).
    mirror.style.boxSizing = 'border-box';
    mirror.style.borderStyle = 'none';
    mirror.style.width = textarea.clientWidth + 'px';
    mirror.style.position = 'absolute';
    mirror.style.visibility = 'hidden';
    mirror.style.overflow = 'hidden';
    mirror.style.top = '0';
    mirror.style.left = '-9999px';
    mirror.style.height = 'auto';
    if (css.whiteSpace === 'normal' || css.whiteSpace === 'nowrap') mirror.style.whiteSpace = 'pre-wrap';
  }

  // The top of the row the text from `index` on starts on.
  function rowTop(value, index) {
    mirror.textContent = value.slice(0, index);
    const span = doc.createElement('span');
    span.textContent = value.slice(index) || END_MARK;
    mirror.appendChild(span);
    return span.offsetTop;
  }

  function isOnEdgeRow(direction) {
    const value = textarea.value;
    const caret = textarea.selectionStart;
    // The start is on the first row and the end on the last, by definition.
    if (direction === 'up' && caret === 0) return true;
    if (direction === 'down' && caret === value.length) return true;
    // Not laid out (hidden, detached): no rows to keep, the logical test decides.
    if (!doc.body || textarea.clientWidth === 0) return true;
    layOut();
    const at = rowTop(value, caret);
    const edge = rowTop(value, direction === 'up' ? 0 : value.length);
    mirror.textContent = '';
    return Math.abs(at - edge) < 2;
  }

  return Object.freeze({
    isOnEdgeRow,
    dispose() {
      if (mirror && mirror.parentNode) mirror.parentNode.removeChild(mirror);
      mirror = null;
    },
  });
}
