// The owner's mouse, touch and keyboard on the live picture of the server's
// browser (browser-live-bridge.js), as the messages src/browser/live-view/
// owner-input.ts reads. Points are fractions of the picture, so its size on
// screen does not matter.
//
// Typing goes to a hidden text box rather than the picture: that is what lets
// an input method, a phone's keyboard and paste work. Nothing typed is kept.
(function () {
  'use strict';

  var MOVE_EVERY_MS = 33;
  var TOUCH_TAP_SLOP = 8;
  var BUTTONS = ['left', 'middle', 'right'];
  var NAMED = /^(Enter|Tab|Backspace|Delete|Escape|Home|End|PageUp|PageDown|Insert|Arrow(Up|Down|Left|Right)|F\d{1,2})$/;

  // A key event as the message key, or null when it is text (or a modifier)
  // that the text box handles. A Mac's Command is the server's Control.
  function chordOf(e) {
    var command = e.ctrlKey || e.metaKey;
    var named = NAMED.test(e.key);
    // AltGr types characters on many keyboards and reports as Ctrl+Alt.
    if (!named && (!command || (e.getModifierState && e.getModifierState('AltGraph')))) return null;
    if (!named && e.key.length !== 1) return null;
    var key = e.key === ' ' ? 'Space' : named ? e.key : e.key.toLowerCase();
    return (command ? 'Control+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + key;
  }

  function attach(canvas, keys, send) {
    var lastMove = 0;
    var touch = null;

    function at(e) {
      var r = canvas.getBoundingClientRect();
      if (!r.width || !r.height) return null;
      var clamp = function (v) { return Math.max(0, Math.min(1, v)); };
      return { x: clamp((e.clientX - r.left) / r.width), y: clamp((e.clientY - r.top) / r.height) };
    }
    function mouse(kind, e, clicks) {
      var p = at(e);
      if (p) send({ t: 'mouse', kind: kind, x: p.x, y: p.y, button: BUTTONS[e.button] || 'left', clicks: clicks || 1 });
    }

    // Clicks in quick succession on one spot are a double or triple click.
    var last = { t: 0, x: 0, y: 0, n: 0 };
    function clickCount(e) {
      var again = Date.now() - last.t < 450 && Math.hypot(e.clientX - last.x, e.clientY - last.y) < 5;
      last = { t: Date.now(), x: e.clientX, y: e.clientY, n: again ? Math.min(3, last.n + 1) : 1 };
      return last.n;
    }

    canvas.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      keys.focus({ preventScroll: true });
      if (canvas.setPointerCapture) { try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* pointer already up */ } }
      if (e.pointerType === 'touch') { touch = { x: e.clientX, y: e.clientY, moved: false }; return; }
      mouse('down', e, clickCount(e));
    });
    canvas.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch') {
        if (!touch) return;
        var dx = touch.x - e.clientX, dy = touch.y - e.clientY;
        if (!touch.moved && Math.hypot(dx, dy) < TOUCH_TAP_SLOP) return;
        // A finger dragged over a page scrolls it.
        var p = at(e), scale = canvas.width / (canvas.getBoundingClientRect().width || 1);
        touch = { x: e.clientX, y: e.clientY, moved: true };
        if (p) send({ t: 'wheel', x: p.x, y: p.y, dx: dx * scale, dy: dy * scale });
        return;
      }
      if (Date.now() - lastMove < MOVE_EVERY_MS) return;
      lastMove = Date.now();
      mouse('move', e);
    });
    canvas.addEventListener('pointerup', function (e) {
      if (e.pointerType === 'touch') {
        if (touch && !touch.moved) { mouse('down', e); mouse('up', e); }
        touch = null;
        return;
      }
      mouse('up', e, last.n);
    });
    canvas.addEventListener('pointercancel', function () { touch = null; });
    canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    canvas.addEventListener('wheel', function (e) {
      e.preventDefault();
      var p = at(e), unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 600 : 1;
      if (p) send({ t: 'wheel', x: p.x, y: p.y, dx: e.deltaX * unit, dy: e.deltaY * unit });
    }, { passive: false });

    keys.addEventListener('keydown', function (e) {
      // The app's own shortcuts are not for a key meant for the page.
      e.stopPropagation();
      if (e.isComposing) return;
      var chord = chordOf(e);
      if (!chord || chord === 'Control+v') return; // text and paste arrive below
      e.preventDefault();
      send({ t: 'key', key: chord });
      if (chord === 'Control+c' || chord === 'Control+x') send({ t: 'copy' });
    });
    function flush() {
      var text = keys.value;
      keys.value = '';
      if (text) send({ t: 'text', text: text });
    }
    keys.addEventListener('input', function (e) { if (!e.isComposing) flush(); });
    keys.addEventListener('compositionend', flush);
  }

  window.laxBrowserLiveInput = { attach: attach, chordOf: chordOf };
})();
