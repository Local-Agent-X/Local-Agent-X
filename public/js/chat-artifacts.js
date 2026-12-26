// Artifacts tab in the right sidebar — lists images, videos, files, and links
// extracted from the chat on screen, or from every chat with the tab's
// "This chat / All chats" switch (server does the extraction, see
// src/routes/artifacts.ts). Also owns tab switching for the sidebar; the
// AGENTS tab keeps everything it had (chat-agent-feeds*.js untouched).
// A row whose file is on this computer carries a button that opens the file's
// location, in the desktop app only, and one that copies its full path
// (file-location.js).

var sidePanelTab = 'agents';
var artifactsCache = null;
var artifactsFetchedAt = 0;
// What artifactsCache holds: a chat's id, or 'all'.
var artifactsCacheFor = '';
var ARTIFACTS_SCOPE_KEY = 'lax_artifacts_scope';
var artifactsScope = (function() {
  try { return localStorage.getItem(ARTIFACTS_SCOPE_KEY) === 'all' ? 'all' : 'chat'; } catch (e) { return 'chat'; }
})();
var artifactsFilter = 'all';
var ARTIFACTS_TTL_MS = 15000;

// Each tab is a #side-tab-<name> button and a #<name>-tab-body pane.
var SIDE_PANEL_TABS = ['overview', 'agents', 'preview', 'inbox', 'artifacts', 'changes', 'browser', 'android', 'terminal'];

// The chat on screen changed: each tab that lists one chat's things turns to
// that chat. Called from every place the chat on screen changes
// (app-sidebar-actions.js), beside the Browser bind and the Preview tab's own.
window.laxSidePanelChat = {
  onChatChanged: function() {
    if (window.laxAgentFeedsScope) window.laxAgentFeedsScope.onChatChanged();
    if (window.laxOverview) window.laxOverview.onChatChanged();
    if (sidePanelTab === 'artifacts') loadArtifacts(false);
    if (window.laxTerminalPanel && window.laxTerminalPanel.onChatChanged) window.laxTerminalPanel.onChatChanged();
    // The device is the same one in every chat; whose agent has it reads differently in each.
    if (sidePanelTab === 'android' && window.laxAndroidTab && window.laxAndroidTab.refresh) window.laxAndroidTab.refresh();
  },
};

// A tab icon in the top bar (#side-tab-strip): it opens a closed panel on that
// tab, turns an open one to it, and closes the panel already showing it.
function sidePanelTabClick(tab) {
  var open = typeof agentFeedsOpen !== 'undefined' && agentFeedsOpen;
  if (open && tab === sidePanelTab) { toggleAgentFeeds(); return; }
  if (!open) toggleAgentFeeds();
  switchSidePanelTab(tab);
}

function switchSidePanelTab(tab) {
  sidePanelTab = tab;
  SIDE_PANEL_TABS.forEach(function(name) {
    var body = document.getElementById(name + '-tab-body');
    var button = document.getElementById('side-tab-' + name);
    if (body) body.style.display = tab === name ? '' : 'none';
    if (button) button.classList.toggle('active', tab === name);
  });
  if (tab === 'artifacts') loadArtifacts(false);
  if (tab === 'changes' && typeof renderFileChangesTab === 'function') renderFileChangesTab();
  // An item posted from an out-of-process worker has no live frame here.
  if (tab === 'inbox' && typeof loadInbox === 'function') loadInbox();
  if (typeof applyAgentFeedsTabWidth === 'function') applyAgentFeedsTabWidth(tab);
  if (tab !== 'browser' && window.laxBrowserWorkspace) {
    window.laxBrowserWorkspace.onTabHidden();
  }
  // The browser pane hosts a native overlay (browser-tab.js) that must be
  // hidden the moment its tab is not the visible one.
  if (window.laxBrowserTab) {
    if (tab === 'browser') window.laxBrowserTab.onTabShown();
    else window.laxBrowserTab.onTabHidden();
  }
  if (tab === 'terminal' && window.laxTerminalPanel) window.laxTerminalPanel.onTabShown();
  if (window.laxOverview) {
    if (tab === 'overview') window.laxOverview.onTabShown();
    else window.laxOverview.onTabHidden();
  }
  if (window.laxPreviewTab) {
    window.laxPreviewTab.rememberTab(tab);
    if (tab === 'preview') window.laxPreviewTab.onTabShown();
  }
  if (window.laxAndroidTab) {
    if (tab === 'android') window.laxAndroidTab.onTabShown();
    else window.laxAndroidTab.onTabHidden();
  }
}

// The chat whose artifacts the tab shows, or 'all'.
function artifactsWanted() {
  var chatId = '';
  try { chatId = (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''; } catch (e) { /* no chat open */ }
  return artifactsScope === 'all' || !chatId ? 'all' : chatId;
}

function setArtifactsScope(scope) {
  artifactsScope = scope === 'all' ? 'all' : 'chat';
  try { localStorage.setItem(ARTIFACTS_SCOPE_KEY, artifactsScope); } catch (e) { /* private mode: the choice lasts the page */ }
  loadArtifacts(false);
}

function loadArtifacts(force) {
  var wanted = artifactsWanted();
  if (!force && artifactsCache && artifactsCacheFor === wanted && Date.now() - artifactsFetchedAt < ARTIFACTS_TTL_MS) {
    renderArtifacts();
    return;
  }
  var list = document.getElementById('artifacts-list');
  // Another chat's list never shows under this chat while its own loads.
  if (artifactsCacheFor !== wanted) artifactsCache = null;
  if (list && !artifactsCache) list.innerHTML = '<div class="artifacts-empty">Loading…</div>';
  apiJson('/api/artifacts' + (wanted === 'all' ? '' : '?session=' + encodeURIComponent(wanted))).then(function(data) {
    // The chat changed while this was in flight: its own request answers it.
    if (wanted !== artifactsWanted()) return;
    artifactsCache = (data && data.artifacts) || [];
    artifactsCacheFor = wanted;
    artifactsFetchedAt = Date.now();
    renderArtifacts();
  }).catch(function(e) {
    if (list) list.innerHTML = '<div class="artifacts-empty">Failed to load artifacts' + (e && e.message ? ': ' + esc(e.message) : '') + '</div>';
  });
}

function setArtifactsFilter(filter) {
  artifactsFilter = filter;
  renderArtifacts();
}

// The buttons of a row: open its location, copy its location. A button's
// click is its own: the row's click opens the file.
var ARTIFACT_REVEAL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
var ARTIFACT_COPY_PATH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
var ARTIFACT_COPIED_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
var ARTIFACT_COPIED_MS = 1500;

// One of a row's buttons. `does` is the page function its click runs.
function artifactButton(cls, label, a, does, filter, i, icon) {
  return '<button type="button" class="artifact-action ' + cls + '" title="' + label + '" aria-label="' + label + ' of ' + esc(a.name) + '" ' +
    'onclick="event.stopPropagation();' + does + '(\'' + filter + '\',' + i + ',this)">' + icon + '</button>';
}

// Pure: can this row's file be shown in its folder? The server marks the rows
// whose file is on disk now (onDisk); a link has no file.
function artifactHasLocation(a) {
  return !!(a && a.onDisk && a.type !== 'link');
}

// The location button only where it works: the desktop app, with the server
// able to reach it (canOpenFileLocation, file-location.js).
if (typeof fileLocationReady !== 'undefined') {
  fileLocationReady.then(function(ok) { if (ok && sidePanelTab === 'artifacts' && artifactsCache) renderArtifacts(); });
}

var ARTIFACT_ICONS = { image: '&#128444;', video: '&#127916;', file: '&#128196;', link: '&#128279;' };
var ARTIFACT_FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'image', label: 'Images' },
  { key: 'video', label: 'Videos' },
  { key: 'file', label: 'Files' },
  { key: 'link', label: 'Links' },
];

function artifactDate(ts) {
  var d = new Date(ts);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' +
    d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function renderArtifacts() {
  var filtersEl = document.getElementById('artifacts-filters');
  var listEl = document.getElementById('artifacts-list');
  if (!filtersEl || !listEl) return;
  var scopeEl = document.getElementById('artifacts-scope');
  if (scopeEl && typeof panelScopeHtml === 'function') {
    scopeEl.innerHTML = panelScopeHtml(artifactsScope, 'setArtifactsScope', 'What this chat made, read or linked', 'Every chat’s artifacts');
  }
  var items = artifactsCache || [];

  var counts = { all: items.length, image: 0, video: 0, file: 0, link: 0 };
  items.forEach(function(a) { if (counts[a.type] !== undefined) counts[a.type]++; });
  filtersEl.innerHTML = ARTIFACT_FILTERS.map(function(f) {
    return '<button class="artifact-filter' + (artifactsFilter === f.key ? ' active' : '') + '" ' +
      'onclick="setArtifactsFilter(\'' + f.key + '\')">' + f.label +
      ' <span class="artifact-filter-count">' + counts[f.key] + '</span></button>';
  }).join('') +
  '<button class="artifact-filter artifacts-refresh" onclick="loadArtifacts(true)" title="Refresh">&#8635;</button>';

  var visible = artifactsFilter === 'all' ? items : items.filter(function(a) { return a.type === artifactsFilter; });
  if (!visible.length) {
    listEl.innerHTML = '<div class="artifacts-empty">' + (artifactsCacheFor === 'all' ? 'No artifacts yet' : 'No artifacts in this chat yet') + '</div>';
    return;
  }
  var locations = typeof canOpenFileLocation === 'function' && canOpenFileLocation();
  var copyable = typeof canCopyFileLocation === 'function' && canCopyFileLocation();
  listEl.innerHTML = visible.map(function(a, i) {
    var copies = artifactOnlyCopies(a);
    return '<div class="artifact-row" data-idx="' + i + '" onclick="openArtifact(\'' + artifactsFilter + '\',' + i + ')" title="' + esc(copies ? 'Copy the path: ' + a.ref : a.ref) + '">' +
      '<span class="artifact-icon">' + (ARTIFACT_ICONS[a.type] || ARTIFACT_ICONS.file) + '</span>' +
      '<div class="artifact-main">' +
        '<div class="artifact-name">' + esc(a.name) + '</div>' +
        '<div class="artifact-ref">' + esc(a.ref) + '</div>' +
        '<div class="artifact-session">' + esc(a.sessionTitle || a.sessionId) + ' &middot; ' + artifactDate(a.ts) + '</div>' +
        (copies ? '<div class="artifact-session">Outside this chat\'s folder and the workspace: click copies its path</div>' : '') +
      '</div>' +
      (locations && artifactHasLocation(a) ? artifactButton('artifact-reveal', 'Open file location', a, 'revealArtifact', artifactsFilter, i, ARTIFACT_REVEAL_ICON) : '') +
      (copyable && artifactHasLocation(a) ? artifactButton('artifact-copy-path', 'Copy file location', a, 'copyArtifactPath', artifactsFilter, i, ARTIFACT_COPY_PATH_ICON) : '') +
    '</div>';
  }).join('');
}

// Pure: a row the panel cannot open, only copy: a file outside the workspace
// (one the agent read from the app's own folder, a system file). It looked
// like every other file and its click copied the path with a toast that was
// easy to miss, so the owner read it as a row that did nothing (2026-12-15).
function artifactOnlyCopies(a) {
  if (!a || a.type === 'link') return false;
  if (/^\/files\//.test(a.ref) || /^\/files\//.test(a.openUrl || '')) return false;
  return !/^\/(images|videos|uploads)\//.test(a.ref);
}

// The row at `idx` of the list as `filter` shows it.
function artifactAt(filter, idx) {
  var items = artifactsCache || [];
  var visible = filter === 'all' ? items : items.filter(function(a) { return a.type === filter; });
  return visible[idx];
}

function revealArtifact(filter, idx) {
  var a = artifactAt(filter, idx);
  if (a) openFileLocation(a.ref, a.sessionId, a.name);
}

// Copies the full path of the row's file. The button shows a tick for a moment
// once the path is on the clipboard; a refusal says why (file-location.js).
function copyArtifactPath(filter, idx, button) {
  var a = artifactAt(filter, idx);
  if (!a) return Promise.resolve(false);
  return copyFileLocation(a.ref, a.sessionId, a.name).then(function(copied) {
    if (!copied || !button) return copied;
    button.innerHTML = ARTIFACT_COPIED_ICON;
    button.classList.add('copied');
    button.title = 'Copied';
    setTimeout(function() {
      button.innerHTML = ARTIFACT_COPY_PATH_ICON;
      button.classList.remove('copied');
      button.title = 'Copy file location';
    }, ARTIFACT_COPIED_MS);
    return copied;
  });
}

function openArtifact(filter, idx) {
  var a = artifactAt(filter, idx);
  if (!a) return;
  if (a.type === 'link') {
    window.open(a.ref, '_blank', 'noopener');
    return;
  }
  // Workspace files: the same opener as a chat link (shared-dom.js), so an
  // Office file goes to its program and anything viewable renders in a window.
  // A tool's path ("workspace/deck.pptx") arrives with the /files/ address the
  // server resolved for it (openUrl).
  var filesUrl = /^\/files\//.test(a.ref) ? a.ref : (/^\/files\//.test(a.openUrl || '') ? a.openUrl : null);
  if (filesUrl) {
    openFileLink(filesUrl);
    return;
  }
  // Served media (/images|/videos|/uploads): a window can't send the auth
  // header, so it opens the link the server signed for this one file
  // (openUrl). The operator token never goes in a URL a browser keeps.
  if (/^\/(images|videos|uploads)\//.test(a.ref)) {
    window.open(a.openUrl || a.ref, '_blank', 'noopener');
    return;
  }
  // Plain file path — copy it so the user can paste into chat or an editor.
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(a.ref).then(function() {
      if (typeof showToast === 'function') showToast('Path copied');
    }, function() {
      if (typeof showToast === 'function') showToast('Could not copy the path: ' + a.ref);
    });
  }
}
