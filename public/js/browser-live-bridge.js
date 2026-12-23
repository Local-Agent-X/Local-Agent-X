// The Browser panel outside the desktop app. There the panel drives a native
// view through window.desktop.browser; here (a server with no screen, opened
// from another computer) this is the same bridge over /ws/browser: a live
// picture of the browser the server runs for the chat, and the owner's hand on
// it. browser-tab.js and browser-session-bind.js use it unchanged.
//
// A click on the picture takes the browser over and the agent waits. It goes
// back on "Hand back", on a message to the chat, or after a few idle minutes
// (src/browser/live-view/user-hold.ts).
(function () {
  'use strict';
  if (window.desktop && window.desktop.browser) return;

  var RECONNECT_MS = 2000;
  var ws = null;
  var queue = [];
  var chat = null;
  var visible = false;
  var state = null;
  var dom = null;
  var clickedAt = { x: 0, y: 0 };
  var note = '';
  var noteTimer = null;
  var handlers = { nav: [], views: [], surfaced: [] };

  function emit(name, value) { handlers[name].forEach(function (cb) { cb(value); }); }

  // ── The connection ─────────
  function connect() {
    if (ws && ws.readyState <= 1) return;
    var token = typeof AUTH_TOKEN !== 'undefined' ? AUTH_TOKEN : '';
    if (!token) return;
    var socket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/browser', ['lax-auth', token]);
    socket.binaryType = 'blob';
    ws = socket;
    socket.onopen = function () {
      socket.send(JSON.stringify({ t: 'chat', chat: chat }));
      if (visible) socket.send(JSON.stringify({ t: 'show', visible: true }));
      queue.splice(0).forEach(function (m) { socket.send(JSON.stringify(m)); });
    };
    socket.onmessage = function (e) {
      if (typeof e.data !== 'string') { draw(e.data, socket); return; }
      var m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      onMessage(m);
    };
    socket.onclose = function () {
      if (ws !== socket) return;
      ws = null;
      queue = [];
      state = null;
      paint();
      if (visible) setTimeout(function () { if (visible) connect(); }, RECONNECT_MS);
    };
  }
  function send(m) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(m)); return; }
    // Input to a picture that is gone means nothing; a request waits for the socket.
    if (m.t === 'mouse' || m.t === 'wheel' || m.t === 'key' || m.t === 'text' || m.t === 'copy') return;
    if (m.t !== 'chat' && m.t !== 'show') queue.push(m);
    connect();
  }

  function onMessage(m) {
    if (m.type === 'where') { if (!m.desktop) emit('surfaced'); return; }
    if (m.type === 'failed') { say(m.message); return; }
    if (m.type === 'copied') {
      if (navigator.clipboard) navigator.clipboard.writeText(m.text).catch(function () { say('Your browser did not allow the copy.'); });
      return;
    }
    if (m.type !== 'state' || m.chat !== chat) return;
    var before = state;
    state = m;
    paint();
    if (JSON.stringify(before && before.tabs) !== JSON.stringify(m.tabs)) emit('views');
    emit('nav', navState());
  }

  function navState() {
    if (state && state.nav) return state.nav;
    return { viewId: undefined, url: '', title: '', canGoBack: false, canGoForward: false, loading: false, loadError: null };
  }

  // ── The pane ─────────
  function el(tag, className, parent) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (parent) parent.appendChild(node);
    return node;
  }
  function button(label, parent, onClick) {
    var b = el('button', 'artifact-filter', parent);
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }
  function build() {
    var body = document.getElementById('browser-tab-body');
    if (dom || !body) return dom;
    var pane = el('div', '', body);
    pane.id = 'browser-live-pane';
    var stage = el('div', 'browser-live-stage', pane);
    var canvas = el('canvas', '', stage);
    var keys = el('textarea', 'browser-live-keys', stage);
    keys.setAttribute('aria-label', 'Type into the page');
    keys.setAttribute('autocomplete', 'off');
    keys.setAttribute('autocapitalize', 'off');
    keys.spellcheck = false;
    var noteEl = el('div', 'browser-live-note', stage);
    var bar = el('div', 'browser-live-bar', pane);
    var who = el('span', 'browser-live-who', bar);
    who.setAttribute('role', 'status');
    var back = button('Hand back', bar, function () { send({ t: 'handback' }); });
    canvas.addEventListener('pointerdown', function (e) {
      var r = stage.getBoundingClientRect();
      clickedAt = { x: e.clientX - r.left, y: e.clientY - r.top };
    });
    window.laxBrowserLiveInput.attach(canvas, keys, send);
    dom = { pane: pane, stage: stage, canvas: canvas, note: noteEl, bar: bar, who: who, back: back, list: null, dialog: null };
    return dom;
  }

  function draw(blob, socket) {
    createImageBitmap(blob).then(function (picture) {
      if (dom && state && state.browser === 'open') {
        if (dom.canvas.width !== picture.width) dom.canvas.width = picture.width;
        if (dom.canvas.height !== picture.height) dom.canvas.height = picture.height;
        dom.canvas.getContext('2d').drawImage(picture, 0, 0);
      }
      picture.close();
    }).catch(function () { /* a broken frame: the next one replaces it */ }).then(function () {
      // The next frame comes once this one is drawn.
      if (socket.readyState === 1) socket.send(JSON.stringify({ t: 'seen' }));
    });
  }

  function say(text) {
    note = text;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(function () { note = ''; paint(); }, 5000);
    paint();
  }

  function emptyText() {
    if (!chat) return 'Open a chat to use its browser.';
    if (!state) return 'Connecting to the browser…';
    if (state.browser === 'desktop') return 'This chat’s browser is open in the Local Agent X desktop app.';
    return 'No page open. Type an address above, or ask the agent to open a site.';
  }

  function paint() {
    if (!build()) return;
    var open = !!state && state.browser === 'open' && !!state.nav;
    var failed = open && !!state.nav.loadError;
    dom.pane.classList.toggle('shown', visible && !failed);
    dom.canvas.style.display = open ? '' : 'none';
    dom.canvas.classList.toggle('held', open && state.held);
    dom.note.textContent = open ? '' : emptyText();
    dom.bar.classList.toggle('held', open && state.held);
    dom.bar.style.display = open || note ? '' : 'none';
    dom.back.style.display = open && state.held ? '' : 'none';
    dom.who.textContent = note || (open && state.held
      ? 'You have the browser. The agent waits until you hand it back.'
      : 'Live view of the agent’s browser. Click the page to take over.');
    paintDropdown(open ? state.dropdown : null);
    paintDialog(open ? state.dialog : null);
  }

  // A page's dropdown list and its alerts are windows of the browser's own,
  // which the picture does not hold, so they are drawn here.
  function paintDropdown(d) {
    var shown = JSON.stringify(d);
    if (dom.list && dom.list.dataset.shown === shown) return;
    if (dom.list) { dom.list.remove(); dom.list = null; }
    if (!d) return;
    var list = dom.list = el('div', 'browser-live-list', dom.stage);
    list.dataset.shown = shown;
    list.setAttribute('role', 'listbox');
    d.options.forEach(function (o, i) {
      var b = el('button', '', list);
      b.type = 'button';
      b.textContent = o.label || '\u00a0';
      b.disabled = o.disabled;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', i === d.selected ? 'true' : 'false');
      b.addEventListener('click', function () { send({ t: 'option', index: i }); });
    });
    var room = dom.stage.getBoundingClientRect();
    list.style.left = Math.max(0, Math.min(clickedAt.x, room.width - list.offsetWidth)) + 'px';
    list.style.top = Math.max(0, Math.min(clickedAt.y, room.height - list.offsetHeight)) + 'px';
  }

  function paintDialog(d) {
    var shown = JSON.stringify(d);
    if (dom.dialog && dom.dialog.dataset.shown === shown) return;
    if (dom.dialog) { dom.dialog.remove(); dom.dialog = null; }
    if (!d) return;
    var box = dom.dialog = el('div', 'browser-live-dialog', dom.stage);
    box.dataset.shown = shown;
    box.setAttribute('role', 'alertdialog');
    el('p', '', box).textContent = d.message || (d.type === 'beforeunload' ? 'Leave this page? Changes you made may not be saved.' : 'The page is asking.');
    var input = d.type === 'prompt' ? el('input', '', box) : null;
    if (input) input.value = d.defaultValue || '';
    var row = el('div', '', box);
    if (d.type !== 'alert') button('Cancel', row, function () { send({ t: 'dialog', accept: false }); });
    button('OK', row, function () { send({ t: 'dialog', accept: true, text: input ? input.value : undefined }); });
  }

  // ── The agent opened a page: bring the panel up, once per chat, so closing
  // it is respected. Not when the desktop app is where that browser shows.
  var surfacedFor = {};
  function onChatEvent(sessionId, _entry, ev) {
    if (!ev || ev.type !== 'tool_start' || ev.toolName !== 'browser' || sessionId !== chat || surfacedFor[sessionId]) return;
    surfacedFor[sessionId] = true;
    send({ t: 'where' });
  }
  if (window.ChatStreamStore && typeof ChatStreamStore.subscribeAll === 'function') ChatStreamStore.subscribeAll(onChatEvent);
  if (document.body) document.body.classList.add('browser-live');

  window.laxLiveBrowser = {
    inPage: true,
    bindChat: function (id) {
      if (id === chat) return;
      chat = id;
      state = null;
      paint();
      if (ws) send({ t: 'chat', chat: id });
      emit('nav', navState());
    },
    setBounds: function (r) {
      if (!build()) return;
      var body = dom.pane.parentElement.getBoundingClientRect();
      dom.pane.style.left = (r.x - body.left) + 'px';
      dom.pane.style.top = (r.y - body.top) + 'px';
      dom.pane.style.width = r.width + 'px';
      dom.pane.style.height = r.height + 'px';
    },
    setVisible: function (on) {
      visible = on;
      paint();
      if (on && !(ws && ws.readyState === 1)) connect();
      else if (ws && ws.readyState === 1) send({ t: 'show', visible: on });
    },
    onNavState: function (cb) { handlers.nav.push(cb); },
    onViewsChanged: function (cb) { handlers.views.push(cb); },
    onAgentSurfaced: function (cb) { handlers.surfaced.push(cb); },
    getNavState: function () { return navState(); },
    listViews: function () { return state ? state.tabs : []; },
    switchView: function (viewId) { send({ t: 'tab', viewId: viewId }); return Object.assign({}, navState(), { viewId: viewId }); },
    newTab: function (url) { send({ t: 'newtab', url: url }); return null; },
    closeView: function (viewId) { send({ t: 'close', viewId: viewId }); return true; },
    navigate: function (url) { send({ t: 'go', url: url }); },
    goBack: function () { send({ t: 'back' }); },
    goForward: function () { send({ t: 'forward' }); },
    reload: function () { send({ t: 'reload' }); },
    stop: function () { send({ t: 'stop' }); },
  };
})();
