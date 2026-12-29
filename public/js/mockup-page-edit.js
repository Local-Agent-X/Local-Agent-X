// ── Hand edits to a mockup — the page's hands ──
// Runs INSIDE a mockup page, installed by the frame bridge
// (apps-ide-frame-bridge.js), which passes it orders only from this page's own
// parent at the UI's origin. The shell's half is mockup-editor.js.
//
// Click selects, drag moves, the handles resize, a double click retypes, Delete
// removes. An element in the page's flow moves by order: it is dropped before
// or after another one, or into an empty box, so the layout still flows at
// every width. One already placed by hand (absolute, fixed) moves by offset, and
// so does any element with Alt held or with the arrow keys (Shift for 10px).
// While editing, the page's own links, buttons and forms do nothing.
//
// What is drawn over the page lives in the shadow of one extra element, so the
// page's elements carry nothing but the edits themselves (mockup-page-log.js).
//
// Keep this file to comments + the single top-level function, with no
// closing-script-tag sequence: it is injected inside a script tag.

function __laxInstallMockupEdit(post, selectorOf) {
  var COLOR = '#40f0f0'; // the element picker's
  var DRAG_START = 4;
  var SMALLEST = 8;
  var KEEPS_ITS_PARENT_KIND = /^(TR|TD|TH|LI|DT|DD|OPTION|TBODY|THEAD|TFOOT)$/;
  var HOLDS_NOTHING = /^(IMG|INPUT|BR|HR|VIDEO|AUDIO|CANVAS|IFRAME|SELECT|TEXTAREA|SVG|OBJECT|EMBED|METER|PROGRESS)$/i;
  var log = __laxMockupLog(selectorOf);
  var on = false;
  var host = null;
  var drawn = {};
  var selected = null;
  var hovered = null;
  var drag = null;
  var typing = null;

  // ── What is drawn over the page ──

  function buildOverlay() {
    host = document.createElement('lax-mockup-overlay');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;display:block!important;pointer-events:none!important;z-index:2147483647!important';
    var root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>div{position:fixed;box-sizing:border-box;display:none}' +
      '#hover{border:1px dashed ' + COLOR + '}#box{border:2px solid ' + COLOR + '}#ghost{border:1px solid ' + COLOR + ';background:' + COLOR + '22}' +
      '#line{background:' + COLOR + '}' +
      '[data-handle]{width:12px;height:12px;background:' + COLOR + ';border:2px solid #0a0a0a;border-radius:50%;pointer-events:auto;touch-action:none}' +
      '[data-handle=e]{cursor:ew-resize}[data-handle=s]{cursor:ns-resize}[data-handle=se]{cursor:nwse-resize}</style>' +
      '<div id="hover"></div><div id="box"></div><div id="ghost"></div><div id="line"></div>' +
      '<div data-handle="e"></div><div data-handle="s"></div><div data-handle="se"></div>';
    ['hover', 'box', 'ghost', 'line'].forEach(function(id) { drawn[id] = root.getElementById(id); });
    ['e', 's', 'se'].forEach(function(id) { drawn[id] = root.querySelector('[data-handle="' + id + '"]'); });
    document.documentElement.appendChild(host);
  }

  function put(name, box) {
    var s = drawn[name].style;
    s.display = box ? 'block' : 'none';
    if (!box) return;
    s.left = box.left + 'px'; s.top = box.top + 'px';
    if (box.width !== undefined) { s.width = box.width + 'px'; s.height = box.height + 'px'; }
  }

  function draw() {
    if (!on) return;
    if (selected && !selected.isConnected) selected = null;
    var r = selected ? selected.getBoundingClientRect() : null;
    var handles = r && !typing && !(drag && drag.how === 'order');
    put('box', r);
    put('hover', hovered && hovered !== selected && hovered.isConnected && !drag && !typing ? hovered.getBoundingClientRect() : null);
    put('e', handles ? { left: r.right - 6, top: r.top + r.height / 2 - 6 } : null);
    put('s', handles ? { left: r.left + r.width / 2 - 6, top: r.bottom - 6 } : null);
    put('se', handles ? { left: r.right - 6, top: r.bottom - 6 } : null);
    if (!drag || !drag.live) { put('ghost', null); put('line', null); }
  }

  function tell() {
    var about = null;
    if (selected) {
      var box = log.boxOf(selected);
      about = { selector: selectorOf(selected), tag: selected.localName, text: log.wordsOf(selected).slice(0, 60), dims: box.w + 'x' + box.h + 'px', note: log.noteOn(selected) };
    }
    post({ type: 'lax-mockup-state', count: log.edits().length, canUndo: log.canUndo(), canRedo: log.canRedo(), typing: !!typing, selected: about });
  }

  function select(el) { selected = el; draw(); tell(); }

  // ── Which element is meant ──

  function editable(el) {
    if (!el || el.nodeType !== 1 || el === host || el === document.body || el === document.documentElement || !document.body.contains(el)) return null;
    // A drawing is one thing: its shapes are not laid out by the page.
    var svg = el.closest('svg');
    while (svg && svg.parentElement && svg.parentElement.closest('svg')) svg = svg.parentElement.closest('svg');
    return svg || el;
  }

  function handleOf(e) {
    var at = e.composedPath ? e.composedPath()[0] : null;
    return at && at.getAttribute ? at.getAttribute('data-handle') : null;
  }

  function isPlaced(el) { return /^(absolute|fixed)$/.test(getComputedStyle(el).position); }

  // ── Dropping an element among others ──

  function hasOwnWords(el) {
    return Array.prototype.some.call(el.childNodes, function(n) { return n.nodeType === 3 && n.nodeValue.trim() !== ''; });
  }

  /** Whether another element can be dropped inside `el`: it lays out children, or is an empty box. */
  function takesChildren(el) { return !HOLDS_NOTHING.test(el.tagName) && !hasOwnWords(el); }

  function sideBySide(parent, child) {
    var style = getComputedStyle(parent);
    if (/flex/.test(style.display)) return !/column/.test(style.flexDirection);
    if (/grid/.test(style.display)) return style.gridTemplateColumns.split(' ').length > 1;
    return /^inline/.test(getComputedStyle(child).display);
  }

  function distance(r, x, y) {
    var dx = Math.max(r.left - x, 0, x - r.right), dy = Math.max(r.top - y, 0, y - r.bottom);
    return dx * dx + dy * dy;
  }

  /** Where a drop at (x, y) puts `el`: { parent, next, line }, or null when nowhere or where it is. */
  function dropAt(el, x, y) {
    var under = editable(document.elementFromPoint(x, y)) || document.body;
    if (el.contains(under)) return null;
    var parent = takesChildren(under) ? under : under.parentElement;
    if (KEEPS_ITS_PARENT_KIND.test(el.tagName)) {
      parent = under.closest(el.parentElement.tagName);
      if (!parent) return null;
    }
    var near = null, best = Infinity;
    Array.prototype.forEach.call(parent.children, function(child) {
      if (child === el || !editable(child) || /^(SCRIPT|STYLE|LINK|META|TEMPLATE)$/.test(child.tagName) || isPlaced(child)) return;
      var r = child.getBoundingClientRect();
      if (!r.width && !r.height) return;
      var d = distance(r, x, y);
      if (d < best) { best = d; near = child; }
    });
    var inside = parent.getBoundingClientRect();
    if (!near) return parent === el.parentElement ? null : { parent: parent, next: null, line: { left: inside.left, top: inside.top, width: inside.width, height: 3 } };
    var r = near.getBoundingClientRect();
    var across = sideBySide(parent, near);
    var past = across ? x > r.left + r.width / 2 : y > r.top + r.height / 2;
    var next = past ? near.nextElementSibling : near;
    if (next === el || (el.parentElement === parent && el.nextElementSibling === next)) return null;
    return {
      parent: parent, next: next,
      line: across ? { left: (past ? r.right : r.left) - 1, top: r.top, width: 3, height: r.height }
        : { left: r.left, top: (past ? r.bottom : r.top) - 1, width: r.width, height: 3 },
    };
  }

  // ── Moving freely and resizing ──

  function px(value) { var n = parseFloat(value); return isFinite(n) ? n : 0; }

  /** Get `el` ready to be shifted: where its left and top start. Null for one that must not be (sticky). */
  function readyToShift(el) {
    var style = getComputedStyle(el);
    if (style.position === 'sticky') return null;
    if (style.position === 'static') { el.style.position = 'relative'; return { left: 0, top: 0 }; }
    var from = { left: px(style.left), top: px(style.top) };
    if (!isPlaced(el)) return from;
    // Pinned by its right or bottom edge, a left or top would stretch it instead.
    var was = el.getBoundingClientRect();
    shift(el, from, 0, 0);
    var now = el.getBoundingClientRect();
    if (Math.abs(now.width - was.width) > 1) el.style.right = 'auto';
    if (Math.abs(now.height - was.height) > 1) el.style.bottom = 'auto';
    return from;
  }

  function shift(el, from, dx, dy) {
    el.style.left = Math.round(from.left + dx) + 'px';
    el.style.top = Math.round(from.top + dy) + 'px';
  }

  function readyToResize(el, handle) {
    if (getComputedStyle(el).display === 'inline') el.style.display = 'inline-block';
    var parent = el.parentElement ? getComputedStyle(el.parentElement) : null;
    if (parent && /flex/.test(parent.display)) {
      var column = /column/.test(parent.flexDirection);
      if (handle.indexOf(column ? 's' : 'e') !== -1) el.style.flex = 'none';
    }
    var style = getComputedStyle(el), box = el.getBoundingClientRect();
    return { width: px(style.width) || box.width, height: px(style.height) || box.height };
  }

  function resize(el, handle, from, dx, dy) {
    var set = function(side, limit, size) {
      el.style[side] = size + 'px';
      if (px(getComputedStyle(el)[side]) < size - 1 && getComputedStyle(el)[limit] !== 'none') el.style[limit] = 'none';
    };
    if (handle.indexOf('e') !== -1) set('width', 'maxWidth', Math.max(SMALLEST, Math.round(from.width + dx)));
    if (handle.indexOf('s') !== -1) set('height', 'maxHeight', Math.max(SMALLEST, Math.round(from.height + dy)));
  }

  // ── The pointer ──

  function onDown(e) {
    if (typing && typing.el.contains(e.target)) return;
    stop(e);
    window.focus();
    if (e.button !== 0) return;
    finishTyping(true);
    var handle = handleOf(e);
    if (handle && selected) { drag = { el: selected, how: 'resize', handle: handle, x: e.clientX, y: e.clientY }; }
    else {
      var el = editable(e.target);
      // Pressing inside the selected element drags it; a plain click then picks what is under the pointer.
      var inSelected = el && selected && selected !== el && selected.contains(el);
      if (!inSelected) select(el);
      if (el) drag = { el: inSelected ? selected : el, clicked: el, how: '', x: e.clientX, y: e.clientY };
    }
  }

  function beginDrag(e) {
    // So the drag goes on past the page's edge. Not from the press: captured
    // there, a double click would land on the overlay, not on the words.
    try { host.setPointerCapture(e.pointerId); } catch (err) { /* the pointer is already up */ }
    drag.live = true;
    drag.from = log.start(drag.el);
    if (drag.how === 'resize') { drag.at = readyToResize(drag.el, drag.handle); return; }
    drag.how = isPlaced(drag.el) || e.altKey ? 'offset' : 'order';
    if (drag.how === 'offset') { drag.at = readyToShift(drag.el); if (!drag.at) drag = null; }
  }

  function onMove(e) {
    if (!drag) {
      var over = typing ? null : editable(e.target);
      if (over !== hovered) { hovered = over; draw(); }
      return;
    }
    stop(e);
    var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.live) {
      if (Math.abs(dx) < DRAG_START && Math.abs(dy) < DRAG_START) return;
      beginDrag(e);
      if (!drag) return;
    }
    if (drag.how === 'resize') resize(drag.el, drag.handle, drag.at, dx, dy);
    else if (drag.how === 'offset') shift(drag.el, drag.at, dx, dy);
    else {
      var r = drag.el.getBoundingClientRect();
      drag.drop = dropAt(drag.el, e.clientX, e.clientY);
      put('ghost', { left: r.left + dx, top: r.top + dy, width: r.width, height: r.height });
      put('line', drag.drop ? drag.drop.line : null);
    }
    draw();
  }

  function onUp(e) {
    if (!drag) return;
    stop(e);
    var was = drag;
    drag = null;
    if (!was.live) { if (was.clicked && was.clicked !== selected) select(was.clicked); draw(); return; }
    if (was.how === 'order') { if (was.drop) log.reorder(was.el, was.drop.parent, was.drop.next); }
    else log.styled(was.from, was.how === 'resize' ? 'resize' : 'move');
    select(was.el);
  }

  function dropDrag() {
    if (!drag) return;
    var was = drag;
    drag = null;
    if (was.live && was.how !== 'order') {
      if (was.from.styleText === null) was.el.removeAttribute('style'); else was.el.setAttribute('style', was.from.styleText);
    }
    draw();
  }

  function onDouble(e) {
    if (typing && typing.el.contains(e.target)) return;
    stop(e);
    startTyping(editable(e.target));
  }

  // ── Retyping ──

  function startTyping(el) {
    // A bold word is retyped with the sentence it stands in.
    while (el && editable(el.parentElement) && hasOwnWords(el.parentElement) && /^inline/.test(getComputedStyle(el).display)) el = el.parentElement;
    if (!el || !hasOwnWords(el) || HOLDS_NOTHING.test(el.tagName)) return;
    finishTyping(true);
    typing = log.startText(el);
    typing.attribute = el.getAttribute('contenteditable');
    el.setAttribute('contenteditable', 'plaintext-only');
    if (el.contentEditable !== 'plaintext-only') el.setAttribute('contenteditable', 'true');
    el.focus();
    var range = document.createRange();
    range.selectNodeContents(el);
    var picked = window.getSelection();
    if (picked) { picked.removeAllRanges(); picked.addRange(range); }
    select(el);
  }

  function finishTyping(keep) {
    if (!typing) return;
    var was = typing;
    typing = null;
    if (was.attribute === null) was.el.removeAttribute('contenteditable'); else was.el.setAttribute('contenteditable', was.attribute);
    log.finishText(was, keep);
    if (window.getSelection()) window.getSelection().removeAllRanges();
    if (was.el.blur) was.el.blur();
    draw();
    tell();
  }

  // ── The keyboard ──

  function typingKey(e) {
    e.stopImmediatePropagation();
    if (e.isComposing) return;
    if (e.key === 'Enter') { e.preventDefault(); finishTyping(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finishTyping(false); }
    // A button takes the space bar as a press.
    else if (e.key === ' ' && typing.el.closest('button,summary')) { e.preventDefault(); document.execCommand('insertText', false, ' '); }
  }

  function nudge(e) {
    var by = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!by) return false;
    var from = log.start(selected), at = readyToShift(selected), far = e.shiftKey ? 10 : 1;
    if (!at) return true;
    from.repeat = true;
    shift(selected, at, by[0] * far, by[1] * far);
    log.styled(from, 'move');
    draw();
    tell();
    return true;
  }

  function onKey(e) {
    if (typing) { typingKey(e); return; }
    var key = (e.key || '').toLowerCase();
    if ((e.ctrlKey || e.metaKey) && (key === 'z' || key === 'y')) { stop(e); go(key === 'y' || e.shiftKey ? 'redo' : 'undo'); return; }
    if (e.ctrlKey || e.metaKey) return;
    if (key === 'escape') { stop(e); if (drag) dropDrag(); else select(null); return; }
    if (key === 'enter' || key === ' ') { stop(e); if (key === 'enter') startTyping(selected); return; }
    if (!selected || drag) return;
    if (key === 'delete' || key === 'backspace') { stop(e); removeSelected(); return; }
    if (nudge(e)) stop(e);
  }

  function removeSelected() {
    if (!selected) return;
    log.remove(selected);
    hovered = null;
    select(null);
  }

  // ── Orders from the shell ──

  function stop(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function block(e) { if (!(typing && typing.el.contains(e.target))) stop(e); }
  function onBlur(e) { if (typing && e.target === typing.el) finishTyping(true); }

  function go(way) {
    dropDrag();
    finishTyping(true);
    var el = log[way]();
    if (el) select(el.isConnected ? el : null);
  }

  function setOn(want) {
    if (want === on) { if (on) tell(); return; }
    if (!want) { dropDrag(); finishTyping(true); }
    on = want;
    var wire = want ? 'addEventListener' : 'removeEventListener';
    [['pointerdown', onDown], ['pointermove', onMove], ['pointerup', onUp], ['pointercancel', dropDrag], ['dblclick', onDouble], ['keydown', onKey],
      ['focusout', onBlur], ['mousedown', block], ['mouseup', block], ['click', block], ['auxclick', block], ['submit', block], ['dragstart', block],
      ['scroll', draw], ['resize', draw], ['load', draw]].forEach(function(pair) { window[wire](pair[0], pair[1], true); });
    if (want) buildOverlay(); else { host.remove(); host = null; selected = hovered = null; }
    draw();
    if (want) tell();
  }

  var ORDERS = {
    undo: function() { go('undo'); },
    redo: function() { go('redo'); },
    parent: function() { if (selected && editable(selected.parentElement)) select(selected.parentElement); },
    remove: removeSelected,
    note: function(d) { if (selected && d.note > 0) { log.note(selected, d.note); tell(); } },
    save: function(d) {
      finishTyping(true);
      post({ type: 'lax-mockup-doc', nonce: d.nonce, html: log.html(), edits: log.edits() });
    },
  };

  /** One order the frame bridge has already checked the sender of. */
  return function(d) {
    if (d.type === 'lax-mockup-edit') setOn(d.on === true);
    else if (d.type === 'lax-mockup-order' && on && Object.prototype.hasOwnProperty.call(ORDERS, d.order)) ORDERS[d.order](d);
  };
}
