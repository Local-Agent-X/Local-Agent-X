// ── Right panel: the Preview tab ──
// A code session's app (an App IDE session, `ide-<appId>`, src/session/mode.ts),
// shown live or as its files by the Preview / Code switch. The loaders are the
// App IDE's own (apps-ide-tools-files.js loadAppPreview / loadAppFileTree /
// fetchAppFile), so an agent-built app is shown one way, from the agent origin,
// and Select is the App IDE's element picker (apps-ide-picker.js), whose picks
// go into the main chat's composer. It refreshes when the session's agent
// changes files or finishes a turn.
//
// The panel's tab belongs to each chat: switching chats turns the open panel
// to the tab that chat last had, and a chat that never chose one gets its
// mode's default — Preview for a code session, Overview for a chat — so a
// chat never shows another chat's app. Whether the
// panel is open belongs to each chat the same way: a chat where the panel was
// never opened shows it closed, so a page browsed in one chat never leaves an
// empty Browser pane standing in the next. Remembered per machine
// (localStorage).
//
// Any chat can also show a mockup the agent opened for hand edits
// (mockup-editor.js), which decides what app that is and keeps this tab from
// reloading or unloading a page with unsaved edits in it.

(function() {
  // The tools whose result can change an app's files, as the App IDE refreshes on.
  const FILE_CHANGING_TOOLS = new Set(['write', 'edit', 'build_app', 'bash']);
  const TAB_BY_CHAT_KEY = 'lax_side_tab_by_chat';
  const OPEN_BY_CHAT_KEY = 'lax_side_open_by_chat';
  const TABS_REMEMBERED = 200;
  const DEFAULT_TAB = { code: 'preview', chat: 'overview' };
  let view = 'preview';
  let shownApp = null;
  let refreshTimer = null;

  function activeAppId() {
    const id = activeChat && activeChat.id;
    if (typeof id !== 'string') return null;
    // A copy of the page being edited by hand stands in for the app it was taken of.
    const copy = window.laxMockupEditor ? window.laxMockupEditor.copyFor(id) : null;
    if (copy) return copy;
    if (id.startsWith('ide-')) return id.slice('ide-'.length);
    return window.laxMockupEditor ? window.laxMockupEditor.appFor(id) : null;
  }

  /** The app whose page holds unsaved hand edits, or null. */
  function unsavedApp() { return window.laxMockupEditor ? window.laxMockupEditor.unsavedApp() : null; }

  function el(id) { return document.getElementById(id); }

  function isShown() {
    const body = el('preview-tab-body');
    return !!body && body.style.display !== 'none';
  }

  /** The mode of the chat now open (sidebar-mode.js chatModeOf). */
  function currentMode() {
    return typeof chatModeOf === 'function' && chatModeOf(activeChat) === 'code' ? 'code' : 'chat';
  }

  function byChat(key) {
    try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
  }

  /** Record a value for the chat now open, keeping the most recent TABS_REMEMBERED chats. */
  function rememberForChat(key, value) {
    if (!activeChat || !activeChat.id) return;
    try {
      const map = byChat(key);
      delete map[activeChat.id];
      map[activeChat.id] = value;
      const ids = Object.keys(map);
      for (const id of ids.slice(0, Math.max(0, ids.length - TABS_REMEMBERED))) delete map[id];
      localStorage.setItem(key, JSON.stringify(map));
    } catch {}
  }

  /** The tab the chat now open should show: its own last one, else its mode's default. */
  function tabForChat() {
    const own = activeChat && byChat(TAB_BY_CHAT_KEY)[activeChat.id];
    return own || DEFAULT_TAB[currentMode()];
  }

  /** Whether the chat now open had the panel open; never opened = closed. */
  function openForChat() {
    return !!(activeChat && byChat(OPEN_BY_CHAT_KEY)[activeChat.id]);
  }

  function setPicker(on) {
    if (typeof togglePicker === 'function') togglePicker('preview', on);
  }

  /** Unload an app the chat now open does not own, shown or not, and stop its picker. */
  function dropForeignApp() {
    const frame = el('preview-tab-frame');
    if (shownApp === null || shownApp === activeAppId() || !frame || unsavedApp() === shownApp) return;
    if (window.laxMockupEditor) window.laxMockupEditor.pageGone();
    frame.src = 'about:blank';
    setPicker(false);
    shownApp = null;
  }

  function render() {
    const appId = activeAppId();
    const empty = el('preview-tab-empty');
    const frame = el('preview-tab-frame');
    const stage = el('preview-tab-stage');
    const files = el('preview-tab-files');
    const title = el('preview-tab-title');
    const picker = el('preview-picker-btn');
    if (!frame || !files || !empty) return;
    // A session with no messages yet carries the server's placeholder title.
    if (title) title.textContent = appId ? (activeChat.title && activeChat.title !== 'New Chat' ? activeChat.title : appId) : '';
    if (picker) picker.style.display = appId && view === 'preview' ? '' : 'none';
    dropForeignApp();
    const showFrame = (on) => { frame.style.display = on ? '' : 'none'; if (stage) stage.style.display = on ? '' : 'none'; };
    // The one frame is held by another chat's unsaved edits.
    const held = appId && unsavedApp() && shownApp !== appId;
    if (!appId || held) {
      showFrame(false);
      files.style.display = 'none';
      empty.style.display = '';
      empty.textContent = held ? `The mockup "${shownApp}" has unsaved edits, made in another chat. Save them there, or discard them to see this app.`
        : 'Nothing to preview yet. Open an app with Edit, or build one, and it shows here.';
      if (held) empty.append(discardHeldButton());
      if (window.laxMockupEditor) window.laxMockupEditor.shown();
      return;
    }
    empty.style.display = 'none';
    showFrame(view === 'preview');
    files.style.display = view === 'code' ? '' : 'none';
    if (view === 'preview' && shownApp !== appId) {
      shownApp = appId;
      loadAppPreview(frame, appId, (id) => id === activeAppId(), () => {
        pickerOnPreviewLoad('preview');
        if (window.laxMockupEditor) window.laxMockupEditor.loaded(appId);
      });
    }
    if (view === 'code') loadAppFileTree(el('preview-tab-tree'), appId, 'openPreviewFile');
    if (window.laxMockupEditor) window.laxMockupEditor.shown();
  }

  function discardHeldButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'artifact-filter mockup-drop-held';
    btn.textContent = 'Discard them';
    btn.onclick = () => window.laxMockupEditor.dropHeld();
    return btn;
  }

  function setView(next) {
    view = next === 'code' ? 'code' : 'preview';
    for (const v of ['preview', 'code']) {
      const btn = el(`preview-view-${v}`);
      if (btn) { btn.classList.toggle('active', v === view); btn.setAttribute('aria-pressed', String(v === view)); }
    }
    if (view === 'code') setPicker(false);
    render();
  }

  function refresh() {
    dropForeignApp();
    shownApp = null;
    if (isShown()) render();
  }

  /** The reload button: unsaved hand edits go only if the user says so. */
  function reloadPressed() {
    if (!window.laxMockupEditor || window.laxMockupEditor.mayReload()) refresh();
  }

  async function openFile(name) {
    const appId = activeAppId();
    if (!appId) return;
    const text = await fetchAppFile(appId, name);
    el('preview-tab-file-name').textContent = name;
    el('preview-tab-file-content').textContent = text === null ? 'Failed to load file' : text;
    el('preview-tab-tree').style.display = 'none';
    el('preview-tab-viewer').style.display = 'flex';
  }

  function closeFile() {
    el('preview-tab-tree').style.display = '';
    el('preview-tab-viewer').style.display = 'none';
  }

  // Refresh after the agent changes files or ends its turn, debounced so
  // writes reach disk first (the App IDE waits the same 500ms).
  if (window.ChatStreamStore && typeof ChatStreamStore.subscribeAll === 'function') {
    ChatStreamStore.subscribeAll(function(sessionId, _entry, ev) {
      if (!ev || !activeChat || sessionId !== activeChat.id || !isShown()) return;
      const changed = (ev.type === 'tool_end' && FILE_CHANGING_TOOLS.has(ev.toolName)) || ev.type === 'done';
      if (!changed) return;
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(function() {
        refreshTimer = null;
        // Unsaved hand edits live in the page: it is reloaded once they are saved or discarded.
        if (!unsavedApp()) refresh();
      }, 500);
    });
  }

  /** The chat now open changed: the panel opens or closes as that chat left it, on its tab. */
  function followChat() {
    // Nothing of another chat's app keeps running behind this chat's tab.
    dropForeignApp();
    const panelOpen = typeof agentFeedsOpen !== 'undefined' && agentFeedsOpen;
    // Opening turns the panel to this chat's tab itself (toggleAgentFeeds).
    if (panelOpen !== openForChat() && typeof toggleAgentFeeds === 'function') { toggleAgentFeeds(); return; }
    const want = tabForChat();
    if (panelOpen && typeof switchSidePanelTab === 'function' && typeof sidePanelTab !== 'undefined' && sidePanelTab !== want) {
      switchSidePanelTab(want);
    } else if (isShown()) {
      render();
    }
  }

  window.laxPreviewTab = {
    onTabShown: render,
    reload: refresh,
    onChatChanged: function() {
      followChat();
      if (window.laxMockupEditor) window.laxMockupEditor.chatChanged();
    },
    /** Remember the tab just chosen for the chat now open. */
    rememberTab: function(tab) { rememberForChat(TAB_BY_CHAT_KEY, tab); },
    /** Remember whether the panel is open for the chat now open. */
    rememberOpen: function(open) { rememberForChat(OPEN_BY_CHAT_KEY, !!open); },
    /** The tab the panel opens on for the chat now open. */
    openingTab: tabForChat,
  };
  window.setPreviewView = setView;
  window.refreshPreviewTab = reloadPressed;
  window.openPreviewFile = openFile;
  window.closePreviewFile = closeFile;
})();
