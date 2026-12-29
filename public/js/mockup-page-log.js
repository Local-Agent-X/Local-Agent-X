// ── Hand edits to a mockup — the page's record of them ──
// Runs INSIDE a mockup page, beside the frame bridge (injected by
// src/server/ide-frame-bridge.ts). mockup-page-edit.js turns gestures into
// calls here; this file changes the document, can take each change back, and
// says at the end exactly what was changed.
//
// How a change is written down:
//   move    by "order": the element was dropped among other elements and now
//           sits somewhere else in the document; before and after name the
//           parent and the place in it. No style is written.
//           by "offset": the element was shifted freely; before and after are
//           its box, and `styles` is what was written on it (left and top, and
//           position: relative on an element that had no position).
//   resize  the box before and after, and the width, height and helpers written.
//   text    the words before and after.
//   delete  the words and box of what was removed.
//   note    the id of a note the user pinned; its words never come through here.
// `selector` names exactly one element at the moment of the edit. `now` names
// the same element in the saved document, when later edits changed its name.
//
// Keep this file to comments + the single top-level function, with no
// closing-script-tag sequence: it is injected inside a script tag.

function __laxMockupLog(selectorOf) {
  var STYLES = ['position', 'left', 'top', 'right', 'bottom', 'width', 'height', 'display', 'flex', 'max-width', 'max-height'];
  var WORDS_MAX = 2000;
  var done = [];
  var undone = [];

  function wordsOf(el) {
    var copy = el.cloneNode(true);
    var drop = copy.querySelectorAll('script,style');
    for (var i = 0; i < drop.length; i++) drop[i].remove();
    var breaks = copy.querySelectorAll('br');
    for (var j = 0; j < breaks.length; j++) breaks[j].replaceWith(' ');
    return copy.textContent.replace(/\s+/g, ' ').trim().slice(0, WORDS_MAX);
  }

  function boxOf(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }

  function placeOf(el) {
    var all = el.parentElement ? Array.prototype.slice.call(el.parentElement.children) : [];
    return { parent: el.parentElement ? selectorOf(el.parentElement) : '', index: all.indexOf(el) + 1, of: all.length };
  }

  function inlineOf(el) {
    var out = {};
    for (var i = 0; i < STYLES.length; i++) out[STYLES[i]] = el.style.getPropertyValue(STYLES[i]);
    return out;
  }

  function setStyleText(el, text) {
    if (text === null) el.removeAttribute('style'); else el.setAttribute('style', text);
  }

  // A subtree as it stands, by node: putting it back returns the very nodes
  // earlier edits hold on to, not copies of them.
  function treeOf(node) {
    return { node: node, data: node.nodeType === 1 ? null : node.nodeValue, kids: Array.prototype.map.call(node.childNodes, treeOf) };
  }
  function putTree(tree) {
    if (tree.data !== null && tree.node.nodeValue !== tree.data) tree.node.nodeValue = tree.data;
    if (tree.node.nodeType !== 1) return;
    while (tree.node.firstChild) tree.node.removeChild(tree.node.firstChild);
    for (var i = 0; i < tree.kids.length; i++) { putTree(tree.kids[i]); tree.node.appendChild(tree.kids[i].node); }
  }

  /** What an edit is told about its element before anything changes. */
  function start(el) {
    return {
      el: el, selector: selectorOf(el), words: wordsOf(el), box: boxOf(el),
      styleText: el.getAttribute('style'), inline: inlineOf(el), width: window.innerWidth,
    };
  }

  function record(from, kind, more) {
    var entry = { el: from.el, kind: kind, selector: from.selector, words: from.words, width: from.width };
    for (var key in more) entry[key] = more[key];
    done.push(entry);
    undone = [];
    return entry;
  }

  /** Written styles are already on the element (they follow the pointer): log them, unless nothing moved. */
  function styled(from, kind) {
    var el = from.el;
    var after = el.getAttribute('style');
    if (after === from.styleText) return null;
    var last = done[done.length - 1];
    // Holding an arrow key is one move, not forty.
    if (from.repeat && last && last.repeat && last.el === el && undone.length === 0) {
      last.after = boxOf(el); last.inlineAfter = inlineOf(el); last.styleAfter = after;
      last.redo = function() { setStyleText(el, last.styleAfter); };
      return last;
    }
    return record(from, kind, {
      by: kind === 'move' ? 'offset' : undefined, repeat: !!from.repeat,
      before: from.box, after: boxOf(el), inlineBefore: from.inline, inlineAfter: inlineOf(el), styleAfter: after,
      undo: function() { setStyleText(el, from.styleText); },
      redo: function() { setStyleText(el, after); },
    });
  }

  function reorder(el, parent, next) {
    var from = start(el);
    var oldParent = el.parentNode, oldNext = el.nextSibling;
    var before = placeOf(el);
    parent.insertBefore(el, next);
    var newNext = el.nextSibling;
    var after = placeOf(el);
    after.selector = selectorOf(el);
    return record(from, 'move', {
      by: 'order', before: before, after: after,
      undo: function() { oldParent.insertBefore(el, oldNext); },
      redo: function() { parent.insertBefore(el, newNext); },
    });
  }

  function remove(el) {
    var from = start(el);
    var parent = el.parentNode, next = el.nextSibling;
    parent.removeChild(el);
    return record(from, 'delete', {
      before: from.box,
      undo: function() { parent.insertBefore(el, next); },
      redo: function() { parent.removeChild(el); },
    });
  }

  function startText(el) {
    var from = start(el);
    from.tree = treeOf(el);
    return from;
  }

  function finishText(from, keep) {
    var el = from.el;
    var words = wordsOf(el);
    if (!keep || words === from.words) { putTree(from.tree); return null; }
    var after = treeOf(el);
    return record(from, 'text', {
      before: from.words, after: words,
      undo: function() { putTree(from.tree); },
      redo: function() { putTree(after); },
    });
  }

  function noteOn(el) {
    for (var i = done.length - 1; i >= 0; i--) if (done[i].kind === 'note' && done[i].el === el) return done[i].note;
    return 0;
  }

  function step(from, to, way) {
    var entry = from.pop();
    if (!entry) return null;
    if (entry[way]) entry[way]();
    to.push(entry);
    return entry.el;
  }

  function writtenStyles(first, last) {
    var out = {};
    for (var i = 0; i < STYLES.length; i++) {
      var name = STYLES[i];
      if (first.inlineBefore[name] !== last.inlineAfter[name]) out[name] = last.inlineAfter[name] || 'removed';
    }
    return out;
  }

  /** The edits as they are sent: what one element went through in the same way
   *  is one edit, first before to last after. An element removed later is told
   *  by its removal alone, except that a note on it stays. */
  function edits() {
    var out = [];
    done.forEach(function(entry, i) {
      var same = function(e) { return e.el === entry.el && e.kind === entry.kind && e.by === entry.by; };
      if (done.slice(i + 1).some(same)) return;
      if (!entry.el.isConnected && entry.kind !== 'delete' && entry.kind !== 'note') return;
      var first = done.filter(same)[0];
      var edit = { kind: entry.kind, selector: first.selector, words: first.words.slice(0, 80), width: entry.width };
      if (entry.by) edit.by = entry.by;
      if (entry.kind === 'note') edit.note = entry.note;
      else { edit.before = first.before; if (entry.kind !== 'delete') edit.after = entry.after; }
      if (first.inlineBefore) edit.styles = writtenStyles(first, entry);
      var now = entry.el.isConnected ? selectorOf(entry.el) : '';
      if (now && now !== first.selector) edit.now = now;
      out.push(edit);
    });
    return out;
  }

  /** The page as a file: the document as it stands, without anything the
   *  server or the editor put in it. A mockup holds no scripts of its own. */
  function html() {
    var root = document.documentElement.cloneNode(true);
    var drop = root.querySelectorAll('script,lax-mockup-overlay');
    for (var i = 0; i < drop.length; i++) drop[i].remove();
    var bare = root.querySelectorAll('[style=""]');
    for (var j = 0; j < bare.length; j++) bare[j].removeAttribute('style');
    return '<!DOCTYPE html>\n' + root.outerHTML + '\n';
  }

  return {
    start: start, styled: styled, reorder: reorder, remove: remove, startText: startText, finishText: finishText,
    note: function(el, id) { return record(start(el), 'note', { note: id }); },
    noteOn: noteOn, wordsOf: wordsOf, boxOf: boxOf, edits: edits, html: html,
    undo: function() { return step(done, undone, 'undo'); },
    redo: function() { return step(undone, done, 'redo'); },
    canUndo: function() { return done.length > 0; },
    canRedo: function() { return undone.length > 0; },
  };
}
