// ── Right panel: editing a mockup by hand (the shell's half) ──
// The agent writes a page as a mockup and calls open_mockup_editor; the Preview
// tab (preview-tab.js) then shows it, in whichever chat asked, with the bar this
// file runs: page width, undo and redo, notes, Discard, and Save and send. The
// page does the moving and resizing itself (mockup-page-edit.js, injected with
// the frame bridge), because the shell cannot reach into another origin.
//
// Save and send asks the page for its document, has the server write it
// (src/routes/apps-mockup.ts) and sends the chat the message the server made of
// the edits, as the user's own action.
//
// The page is not trusted: a script in it can post any of these messages. One
// counts only while the user is editing that very app, from the preview frame's
// own window and origin, with the preview on screen and nothing over it (the
// tests a pick passes, apps-ide-picker.js). The document counts only as the
// answer to a Save the user pressed: it must carry that press's one-time number.
// The page is never told what the user's notes say.
//
// Unsaved edits live in the page, so while there are any the preview is not
// reloaded and not given to another chat; what the agent changes meanwhile is
// shown once they are saved or discarded.

(function() {
  const SURFACE = 'preview';
  const APP_ID = /^[a-zA-Z0-9_-]{1,64}$/;
  const APP_BY_CHAT_KEY = 'lax_mockup_by_chat';
  const SEEN_KEY = 'lax_mockup_requests_seen';
  const CHATS_REMEMBERED = 200;
  const ANSWER_MS = 10000;
  const DESKTOP_WIDTH = 1280;
  const WIDTH_MIN = 240;
  const WIDTH_MAX = 3840;
  const NOTE_MAX = 1000;
  const LABEL_MAX = 80;

  // The editing under way, or null: which app for which chat, what the page
  // last said of itself, and the notes, whose words stay on this side.
  let edit = null;
  // The width the page is shown at, kept from one mockup to the next.
  let view = { name: 'desktop', width: DESKTOP_WIDTH };
  let sizes = {};
  // Chats whose mockup starts in edit mode the next time it loads; those of them
  // the agent just asked about, where the panel is opened too; and messages of
  // saves that finished after the user had gone to another chat.
  const wanted = new Map();
  const bring = new Set();
  const unsent = new Map();
  let shownMockup = '';
  // The app the preview shows, mockup or not, and the chats editing a copy of a
  // page that already exists (page-copy.js): the copy's app, and the panel tab
  // to go back to when it is saved or discarded.
  let shownApp = '';
  const copies = new Map();

  function el(id) { return document.getElementById(id); }
  function chatId() { return typeof activeChat !== 'undefined' && activeChat && activeChat.id ? activeChat.id : ''; }
  function dirty() { return !!edit && (edit.count > 0 || edit.typing || edit.saving); }
  function editsWords() { return edit.count < 2 ? '1 unsaved edit' : `${edit.count} unsaved edits`; }

  // ── Which chat shows which mockup ──

  function appsByChat() {
    try { return JSON.parse(localStorage.getItem(APP_BY_CHAT_KEY) || '{}') || {}; } catch { return {}; }
  }

  function rememberApp(chat, app) {
    const map = appsByChat();
    delete map[chat];
    if (app) map[chat] = app;
    const ids = Object.keys(map);
    for (const id of ids.slice(0, Math.max(0, ids.length - CHATS_REMEMBERED))) delete map[id];
    try { localStorage.setItem(APP_BY_CHAT_KEY, JSON.stringify(map)); } catch {}
  }

  function copyFor(chat) { return copies.has(chat) ? copies.get(chat).app : null; }

  /** `chat` edits `app`, a copy just made of the page it was looking at. */
  function editCopy(chat, app, backTo) {
    if (!chat || !APP_ID.test(app || '')) return;
    copies.set(chat, { app, backTo });
    wanted.set(chat, app);
    bring.add(chat);
    if (chat === chatId()) openHere();
  }

  /** The copy's edits were sent or dropped: the chat sees its own app again. */
  function copyDone(chat) {
    const copy = copies.get(chat);
    if (!copy) return;
    copies.delete(chat);
    if (copy.backTo && chat === chatId() && typeof switchSidePanelTab === 'function') switchSidePanelTab(copy.backTo);
  }

  function appFor(chat) {
    if (copies.has(chat)) return copies.get(chat).app;
    const app = chat ? appsByChat()[chat] : null;
    return typeof app === 'string' && APP_ID.test(app) ? app : null;
  }

  /** Whether this request was already acted on: a reconnect replays a running turn's events. */
  function seenBefore(callId) {
    if (!callId) return false;
    try {
      const seen = JSON.parse(sessionStorage.getItem(SEEN_KEY) || '[]');
      if (seen.includes(callId)) return true;
      sessionStorage.setItem(SEEN_KEY, JSON.stringify([...seen, callId].slice(-50)));
    } catch {}
    return false;
  }

  /** The agent asked for this chat's user to edit a mockup (mockup_edit_request). */
  function requested(chat, event) {
    if (!chat || !event || !APP_ID.test(event.app || '') || seenBefore(event.toolCallId)) return;
    rememberApp(chat, event.app);
    wanted.set(chat, event.app);
    bring.add(chat);
    if (chat === chatId()) openHere();
  }

  /** Bring the chat now open to its mockup, ready to edit. */
  function openHere() {
    bring.delete(chatId());
    if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen && typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
    if (typeof switchSidePanelTab === 'function') switchSidePanelTab('preview');
    if (typeof setPreviewView === 'function') setPreviewView('preview');
    // The agent may have rewritten the page since it was last shown.
    if (!dirty()) reloadPreview();
  }

  function reloadPreview() { if (window.laxPreviewTab) window.laxPreviewTab.reload(); }

  // ── Starting and ending ──

  async function about(app) {
    try {
      const r = await fetch(`${API}/api/apps/${app}/mockup`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }

  /** The preview finished loading `app`: a new document, with nothing edited in it. */
  async function loaded(app) {
    shownMockup = '';
    shownApp = app;
    const chat = chatId();
    const start = wanted.get(chat) === app || (!!edit && edit.app === app && edit.chat === chat);
    if (start) begin(app, chat);
    else if (edit) end();
    const mine = edit;
    const info = await about(app);
    if (!info || edit !== mine) return;
    if (info.viewports) sizes = info.viewports;
    if (!info.mockup) {
      wanted.delete(chat);
      if (mine) end();
      // Deleted since: the chat has nothing of this app to show.
      if (!info.exists && appFor(chat) === app) rememberApp(chat, null);
      // An app that is no mockup still gets the button: it is copied first.
      draw();
      return;
    }
    shownMockup = app;
    if (mine) mine.version = info.version;
    draw();
  }

  function begin(app, chat) {
    wanted.delete(chat);
    if (typeof pickerOff === 'function') pickerOff(SURFACE);
    edit = { app, chat, origin: _previewOriginOf(SURFACE), version: '', count: 0, typing: false, canUndo: false, canRedo: false, selected: null, notes: {}, nextNote: 1, press: '', timer: 0, saving: false };
    order({ type: 'lax-mockup-edit', on: true });
    say('Click something to select it. Drag to move, pull a dot to resize, double-click to retype, Delete to remove.');
    draw();
    panelWidth();
  }

  function end() {
    if (!edit) return;
    clearTimeout(edit.timer);
    order({ type: 'lax-mockup-edit', on: false });
    edit = null;
    draw();
    panelWidth();
  }

  function startHere() {
    // An app that is no mockup is copied first (page-copy.js).
    if (!shownMockup && shownApp && window.laxPageCopy) { window.laxPageCopy.fromPreview(shownApp); return; }
    if (!shownMockup) return;
    wanted.set(chatId(), shownMockup);
    reloadPreview();
  }

  function discard() {
    if (!edit || edit.saving) return;
    if (dirty() && !confirm(`Discard ${editsWords()} to this mockup?`)) return;
    const chat = edit.chat;
    end();
    copyDone(chat);
    reloadPreview();
  }

  /** The panel takes the room a page needs while one is edited (chat-agent-feeds-resize.js). */
  function panelWidth() {
    if (typeof sidePanelTab !== 'undefined' && sidePanelTab === 'preview' && typeof applyAgentFeedsTabWidth === 'function') applyAgentFeedsTabWidth('preview');
  }

  // ── Talking to the page ──

  function order(message) {
    const page = _previewWindowOf(SURFACE);
    if (page && edit && edit.origin) page.postMessage(message, edit.origin);
  }

  function onScreen() { return _previewVisible(SURFACE) && _previewUncovered(SURFACE); }

  window.addEventListener('message', (e) => {
    if (!edit || _pickerSurfaceOf(e) !== SURFACE || e.origin !== edit.origin) return;
    const d = e.data;
    if (!d || (d.type !== 'lax-mockup-state' && d.type !== 'lax-mockup-doc') || edit.chat !== chatId() || !onScreen()) return;
    if (d.type === 'lax-mockup-state') { readState(d); return; }
    if (!edit.press || d.nonce !== edit.press) return;
    // One press takes one document.
    edit.press = '';
    clearTimeout(edit.timer);
    if (typeof d.html !== 'string' || !Array.isArray(d.edits)) { edit.saving = false; say('The page did not answer as expected. Nothing was saved.'); draw(); return; }
    save({ html: d.html, edits: d.edits }, false);
  });

  function line(value, invisible) {
    return typeof value === 'string' ? _plainPickValue(value.slice(0, 2000), invisible).slice(0, LABEL_MAX) : '';
  }

  function readState(d) {
    edit.count = Number.isInteger(d.count) && d.count > 0 ? Math.min(d.count, 9999) : 0;
    edit.typing = d.typing === true;
    edit.canUndo = d.canUndo === true;
    edit.canRedo = d.canRedo === true;
    const s = d.selected && typeof d.selected === 'object' ? d.selected : null;
    const was = edit.selected ? edit.selected.key : '';
    edit.selected = s && {
      key: typeof s.selector === 'string' ? s.selector.slice(0, 2000) : '',
      label: [line(s.text, PICK_TEXT_INVISIBLE), line(s.dims, PICK_TEXT_INVISIBLE), line(s.selector, PICK_SELECTOR_INVISIBLE)].filter(Boolean).join(' · '),
      note: Number.isInteger(s.note) && Object.hasOwn(edit.notes, s.note) ? s.note : 0,
    };
    const field = el('mockup-note');
    if (field && (edit.selected ? edit.selected.key : '') !== was) field.value = edit.selected && edit.selected.note ? edit.notes[edit.selected.note] : '';
    draw();
  }

  function pinNote() {
    const field = el('mockup-note');
    const words = field ? field.value.trim().slice(0, NOTE_MAX) : '';
    if (!edit || edit.saving || !edit.selected || !words) return;
    const id = edit.nextNote++;
    edit.notes[id] = words;
    order({ type: 'lax-mockup-order', order: 'note', note: id });
    say('Note pinned to this element.');
  }

  function tellPage(what) { if (edit && !edit.saving) order({ type: 'lax-mockup-order', order: what }); }

  // ── Saving ──

  function pressSave() {
    if (!edit || edit.saving) return;
    if (!edit.version) { say('The page is still loading. Try again in a moment.'); return; }
    if (!onScreen()) { say('Close what is covering the preview first.'); return; }
    // A note still in the field was meant to go along.
    const field = el('mockup-note');
    if (field && edit.selected && field.value.trim() && field.value.trim() !== edit.notes[edit.selected.note]) pinNote();
    const mine = edit;
    mine.saving = true;
    mine.press = crypto.randomUUID();
    mine.timer = setTimeout(() => {
      if (edit !== mine) return;
      mine.press = ''; mine.saving = false;
      say('The page did not answer. Your edits are still in it: try again.');
      draw();
    }, ANSWER_MS);
    say('Saving…');
    order({ type: 'lax-mockup-order', order: 'save', nonce: mine.press });
    draw();
  }

  async function save(page, overwrite) {
    const mine = edit;
    let status = 0, data = {};
    try {
      const r = await fetch(`${API}/api/apps/${mine.app}/mockup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        body: JSON.stringify({ ...page, notes: mine.notes, view: viewSent(), version: mine.version, sessionId: mine.chat, overwrite }),
      });
      status = r.status;
      data = await r.json().catch(() => ({}));
    } catch (e) { data = { error: e.message }; }
    if (edit !== mine) return;
    if (status === 200 && data.ok && typeof data.message === 'string') {
      mine.count = 0;
      mine.typing = false;
      mine.saving = false;
      end();
      copyDone(mine.chat);
      reloadPreview();
      deliver(mine.chat, data.message);
      return;
    }
    if (data.changed && !overwrite && confirm('The agent changed this page while you were editing. Save yours over it? Its version is kept as a snapshot.')) {
      save(page, true);
      return;
    }
    mine.saving = false;
    say(`Not saved. ${data.error || `The server answered ${status || 'nothing'}.`}`);
    draw();
  }

  /** The user's save goes to the chat it was made for, now or when they are back in it. */
  function deliver(chat, message) {
    if (chat !== chatId() || typeof window.tellAgent !== 'function') { unsent.set(chat, message); return; }
    window.tellAgent(message);
  }

  // ── The width the page is shown at ──

  /** The page's size in its own pixels, and how far it is shrunk to fit the pane. */
  function fit() {
    const stage = el('preview-tab-stage');
    const pane = { w: stage ? stage.clientWidth : 0, h: stage ? stage.clientHeight : 0 };
    const device = sizes[view.name];
    const width = device ? device.width : view.name === 'custom' ? view.width : Math.max(DESKTOP_WIDTH, pane.w);
    const across = pane.w ? Math.min(1, pane.w / width) : 1;
    const scale = device && pane.h ? Math.min(across, pane.h / device.height) : across;
    return { width, height: device ? device.height : Math.round(pane.h / scale), scale, pane };
  }

  function viewSent() {
    const { width, height } = fit();
    return { name: view.name, width, height };
  }

  function layOut() {
    const frame = el('preview-tab-frame');
    if (!frame) return;
    const s = frame.style;
    if (!edit) { s.position = s.width = s.height = s.left = s.top = s.transform = s.transformOrigin = ''; return; }
    const { width, height, scale, pane } = fit();
    s.position = 'absolute';
    s.width = `${width}px`;
    s.height = `${height}px`;
    s.transformOrigin = '0 0';
    s.transform = scale === 1 ? '' : `scale(${scale})`;
    s.left = `${Math.max(0, Math.round((pane.w - width * scale) / 2))}px`;
    s.top = `${Math.max(0, Math.round((pane.h - height * scale) / 2))}px`;
  }

  function setView(name, width) {
    const wide = Math.round(Number(width));
    if (name === 'custom' && !(wide >= WIDTH_MIN && wide <= WIDTH_MAX)) { say(`A width is between ${WIDTH_MIN} and ${WIDTH_MAX} pixels.`); return; }
    view = { name, width: name === 'custom' ? wide : view.width };
    draw();
  }

  // ── The bar ──

  function say(words) { const at = el('mockup-status'); if (at) at.textContent = words; }

  function draw() {
    const here = !!edit && edit.chat === chatId();
    const bar = el('mockup-bar');
    const codeShown = el('preview-tab-stage') && el('preview-tab-stage').style.display === 'none';
    if (bar) bar.style.display = here && !codeShown ? '' : 'none';
    const open = el('mockup-edit-btn');
    if (open) {
      open.style.display = !edit && shownApp && !codeShown ? '' : 'none';
      open.title = shownMockup ? 'Move, resize and retype things on this mockup yourself'
        : 'Copy this page as it looks now and change the copy yourself. Your edits go to the agent to make in the app.';
    }
    const picker = el('preview-picker-btn');
    if (picker && here) picker.style.display = 'none';
    layOut();
    if (!here || !bar) return;
    for (const name of ['phone', 'tablet', 'desktop']) {
      const btn = el(`mockup-view-${name}`);
      if (btn) { btn.classList.toggle('active', view.name === name); btn.setAttribute('aria-pressed', String(view.name === name)); }
    }
    const width = el('mockup-width');
    if (width && document.activeElement !== width) width.value = String(fit().width);
    const busy = edit.saving;
    const able = { 'mockup-undo': edit.canUndo, 'mockup-redo': edit.canRedo, 'mockup-parent': !!edit.selected, 'mockup-remove': !!edit.selected, 'mockup-note': !!edit.selected, 'mockup-pin': !!edit.selected, 'mockup-discard': true, 'mockup-save': true };
    for (const [id, on] of Object.entries(able)) { const at = el(id); if (at) at.disabled = busy || !on; }
    if (el('mockup-count')) el('mockup-count').textContent = edit.count === 1 ? '1 edit' : `${edit.count} edits`;
    if (el('mockup-selected')) el('mockup-selected').textContent = edit.selected ? edit.selected.label : 'Nothing selected';
  }

  // ── What the Preview tab asks ──

  window.laxMockupEditor = {
    requested, appFor, copyFor, editCopy, loaded, startHere, discard, setView, pinNote,
    undo: () => tellPage('undo'),
    redo: () => tellPage('redo'),
    selectParent: () => tellPage('parent'),
    removeSelected: () => tellPage('remove'),
    save: pressSave,
    editing: () => !!edit,
    /** The preview was drawn: the bar goes with the page it belongs to. */
    shown: () => {
      draw();
      if (edit && edit.chat === chatId()) order({ type: 'lax-mockup-edit', on: true });
    },
    /** The app whose unsaved edits keep the preview's page loaded, or null. */
    unsavedApp: () => (dirty() ? edit.app : null),
    /** The preview's page is about to go, with nothing unsaved in it: editing resumes when its chat is back. */
    pageGone: () => { shownMockup = ''; shownApp = ''; if (edit) { wanted.set(edit.chat, edit.app); end(); } },
    /** Whether the user agrees to a reload, which drops unsaved edits. */
    mayReload: () => {
      if (!dirty()) return true;
      if (edit.saving || !confirm(`Reload the page and lose ${editsWords()}?`)) return false;
      edit.count = 0;
      edit.typing = false;
      return true;
    },
    /** Drop edits held for another chat, which the user asked for from this one. */
    dropHeld: () => { if (!edit || edit.saving) return; end(); reloadPreview(); },
    chatChanged: () => {
      draw();
      const chat = chatId();
      const message = unsent.get(chat);
      if (message !== undefined) { unsent.delete(chat); deliver(chat, message); }
      if (bring.has(chat)) openHere();
    },
  };

  if (typeof ResizeObserver === 'function' && el('preview-tab-stage')) new ResizeObserver(() => { if (edit) draw(); }).observe(el('preview-tab-stage'));
  // In a browser tab, closing it asks first. The desktop window has no such
  // question to show: there a page that objects just does not close.
  if (!window.desktop) window.addEventListener('beforeunload', (e) => { if (dirty()) e.preventDefault(); });
})();
