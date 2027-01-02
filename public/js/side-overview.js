// ── Side panel: Overview ──
//
// The right panel's first view: what the chat on screen is doing now (its
// live build or job, else its reply in progress), its project's plan and spec to read, how much of its
// context is used and how much is left of the plan it runs on
// (side-overview-plan.js), and its background work. A summary over what other parts
// already keep, so it adds no state of its own beyond the open document:
//   agentFeedsData / visibleAgentFeeds   chat-agent-feeds*.js
//   the reply in progress                ChatStreamStore, chat-voice-turn-now.js
//   window.lastContextStatus             chat-status-bar-indicators.js
//   GET /api/session-folder/docs, /doc   src/routes/session-folder.ts
//   GET /api/session-folder/processes    the programs it started, still running
// A document opens here, rendered with md() (shared.js), with a way back. A
// build wrote its spec and plan and the owner had no way to read them but to
// ask (2026-11-25). A reply that closes on a document (wrap_up's `open`: a plan
// put up for approval) opens it here as it arrives, panel and all, and the
// reply's "Read …" button opens it again (showDoc). The Now row opens its job
// in Agents; Context opens what the context is spent on, and a Background
// program opens its command, output and Stop (side-overview-detail.js).
//
// Pure HTML: overviewHtml(view), overviewDocHtml(doc). External deps at call
// time: esc, md, apiJson, apiFetch, apiPost (shared.js), activeChat, isTerminalStatus,
// formatTokens, jobElapsedLabel (chat-agent-feeds*.js), overviewContextHtml,
// overviewProcessHtml (side-overview-detail.js).

var OVERVIEW_REFRESH_MS = 2000;
var OVERVIEW_DOCS_TTL_MS = 15000;
// The documents a /greenfield project's owner reads first, in this order.
var OVERVIEW_DOC_ORDER = ['spec/plan.md', 'spec/product.md', 'spec/constitution.md', 'spec/ledger.md', 'spec/build-state.md'];

// `doc` and `file` ({ path, line, endLine, data }) take the panel in place of
// the Overview. `context` ({ status, opened, meter, asked, answered, failed }), `process` ({ id, detail }) and
// `contents` (true) drop down under their row, each opened and closed by it.
var overviewState = { chatId: '', docs: [], docsAt: 0, doc: null, process: null, context: null, file: null, contents: false, timer: 0, processes: [] };

function overviewLabel(rec) {
  return String((rec && (rec.name || rec.id)) || '').replace(/^Worker: /, '');
}

// Pure: the chat's live work. `now`: the root job still running (a build, a
// delegated task), with the worker it is on, else the reply in progress
// (`turn`, overviewTurn); `background`: every live record.
function overviewWork(feeds, now, turn) {
  var ids = Object.keys(feeds || {});
  var live = ids.map(function (id) { return feeds[id]; }).filter(function (r) { return r && !isTerminalStatus(r.status); });
  var roots = live.filter(function (r) { return !r.parentOpId || !feeds[r.parentOpId]; });
  var root = roots[0] || null;
  var worker = root ? live.filter(function (r) { return r.parentOpId === root.id; }).sort(function (a, b) { return (b.startedAt || 0) - (a.startedAt || 0); })[0] : null;
  var tokens = 0;
  if (root) for (var i = 0; i < ids.length; i++) {
    var r = feeds[ids[i]];
    if (r && (r.id === root.id || r.parentOpId === root.id)) tokens += Number(r.totalTokens) || 0;
  }
  return {
    now: root ? { id: root.id, title: overviewLabel(root), on: worker ? overviewLabel(worker) : '', elapsed: jobElapsedLabel(root.startedAt, 0, now), tokens: tokens }
      : turn ? { id: '', title: 'Working on your message', on: turn.step, elapsed: formatElapsed(now - turn.startedAt), tokens: 0 } : null,
    background: live.map(function (r) { return { id: r.id, title: overviewLabel(r), status: r.status }; }),
  };
}

// The reply in progress in this chat, typed (ChatStreamStore) or spoken
// (chat-voice-turn-now.js), or null. Only jobs counted once, so this said
// "Nothing running" through every ordinary reply (2026-12-25).
function overviewTurn(chatId) {
  var typed = window.ChatStreamStore && ChatStreamStore.isStreaming(chatId) ? ChatStreamStore.get(chatId) : null;
  var entry = typed || (typeof voiceTurnOf === 'function' ? voiceTurnOf(chatId) : null);
  return entry ? { step: turnStepText(entry), startedAt: entry.turnStartedMs || Date.now() } : null;
}

// Pure: the documents in reading order: the known ones first, then the rest by name.
function overviewSortDocs(docs) {
  var rank = function (p) { var i = OVERVIEW_DOC_ORDER.indexOf(p); return i < 0 ? OVERVIEW_DOC_ORDER.length : i; };
  return (docs || []).slice().sort(function (a, b) { return rank(a.path) - rank(b.path) || String(a.path).localeCompare(String(b.path)); });
}

// Pure: a row that drops its detail down under itself: `open` the detail's
// HTML, or '' while closed. The chevron says which.
function overviewDropHtml(rowHtml, open) {
  return '<div class="overview-drop-row' + (open ? ' open' : '') + '">' + rowHtml + '</div>' +
    (open ? '<div class="overview-drop">' + open + '</div>' : '');
}

function overviewChevron() {
  return '<span class="overview-chevron" aria-hidden="true"></span>';
}

function overviewSection(label, body) {
  return '<div class="overview-section"><div class="overview-label">' + esc(label) + '</div>' + body + '</div>';
}

// Pure: a running program's line: its command, cut to what fits.
function overviewProcessTitle(p) {
  var cmd = String((p && p.command) || '').replace(/\s+/g, ' ').trim();
  return cmd.length > 70 ? cmd.slice(0, 69) + '…' : cmd;
}

// Pure: the Overview. `view` = { work, docs, context, plan, processes, changes,
// asked, open }; `plan` = its section's HTML (side-overview-plan.js); `open` = { context, contents, processId, process }: the HTML
// of each detail dropped down, absent while closed.
function overviewHtml(view) {
  var v = view || {};
  var o = v.open || {};
  var w = v.work || { now: null, background: [] };
  var now = w.now
    ? (w.now.id ? '<div class="overview-open" data-overview-job="' + esc(w.now.id) + '" title="Open in Agents">' : '<div>') +
      '<div class="overview-now-title">' + esc(w.now.title) + '</div>' +
      (w.now.on ? '<div class="overview-muted">' + esc(w.now.on) + '</div>' : '') +
      '<div class="overview-muted">' + esc(w.now.elapsed) + (w.now.tokens > 0 ? ' · ' + esc(formatTokens(w.now.tokens)) + ' tokens' : '') + '</div></div>'
    : '<div class="overview-muted">Nothing running in this chat</div>';
  var docs = overviewSortDocs(v.docs);
  var docList = docs.length
    ? docs.map(function (d) {
        return '<button type="button" class="overview-doc" data-overview-doc="' + esc(d.path) + '" title="Read ' + esc(d.path) + '">' +
          '<span class="overview-doc-name">' + esc(d.path) + '</span></button>';
      }).join('')
    : '<div class="overview-muted">No plan or spec in this chat\'s project yet</div>';
  var c = v.context;
  var context = overviewDropHtml('<div class="overview-open" data-overview-context role="button" tabindex="0" aria-expanded="' + !!o.context + '" title="What the context is spent on">' + (c && c.maxTokens
    ? '<div class="overview-row"><span>' + Math.round(c.percentage || 0) + '% used</span><span class="overview-muted">' +
        esc(formatTokens(c.usedTokens || 0)) + ' / ' + esc(formatTokens(c.maxTokens)) + overviewChevron() + '</span></div>' +
      '<div class="overview-bar"><i style="width:' + Math.min(100, Math.max(0, Math.round(c.percentage || 0))) + '%"></i></div>'
    : '<div class="overview-row"><span class="overview-muted">Not measured yet</span>' + overviewChevron() + '</div>') + '</div>', o.context || '');
  var procs = (v.processes || []).map(function (p) { return { id: p.id, title: overviewProcessTitle(p), process: true }; });
  var bgAll = w.background.concat(procs);
  var bg = bgAll.length
    ? bgAll.slice(0, 8).map(function (b) {
        var attr = b.process ? 'data-overview-process' : 'data-overview-job';
        var tip = b.process ? 'Show the whole command, its output and Stop' : 'Open in Agents';
        var row = '<div class="overview-row overview-open" ' + attr + '="' + esc(b.id) + '" title="' + esc(tip) + '"><span class="overview-dot"></span><span class="overview-bg-title">' + esc(b.title) + '</span>' + (b.process ? overviewChevron() : '') + '</div>';
        return b.process ? overviewDropHtml(row, o.processId === b.id ? (o.process || '') : '') : row;
      }).join('')
    : '<div class="overview-muted">No background work</div>';
  // Every file the chat changed, one click from its diffs (chat-file-changes.js).
  var ch = v.changes || null;
  var changes = ch && ch.files
    ? '<div class="overview-row overview-open" data-overview-changes title="Every file this chat changed, with its diff"><span>' + ch.files + ' file' + (ch.files === 1 ? '' : 's') + '</span>' +
      '<span class="overview-muted"><span class="fc-add">+' + ch.added + '</span> <span class="fc-del">-' + ch.removed + '</span></span></div>'
    : '<div class="overview-muted">No files changed yet</div>';
  var asked = Number(v.asked) || 0;
  var contents = asked
    ? overviewDropHtml('<div class="overview-row overview-open" data-overview-contents title="Every message you sent here, to jump to"><span>' + asked + ' message' + (asked === 1 ? '' : 's') + ' from you</span>' + overviewChevron() + '</div>', o.contents || '')
    : '<div class="overview-muted">No messages yet</div>';
  return overviewSection('Now', now) + overviewSection('Contents', contents) + overviewSection('Plan and spec', docList) + overviewSection('Changed in this chat', changes) +
    overviewSection('Context', context) + (v.plan || '') + overviewSection('Background', bg);
}

// Pure: one document, rendered, with the way back.
function overviewDocHtml(doc) {
  return '<div class="overview-doc-head"><button type="button" class="artifact-filter" data-overview-back>&#8592; Overview</button>' +
    '<span class="overview-doc-path">' + esc(doc.path) + '</span></div>' +
    '<div class="overview-doc-body chat-md">' + (doc.text == null ? '<div class="overview-muted">Could not read this document</div>' : md(doc.text)) + '</div>';
}

function overviewChatId() {
  try { return (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''; } catch (e) { return ''; }
}

async function overviewLoadDocs(force) {
  var chatId = overviewChatId();
  if (!chatId) { overviewState.docs = []; return; }
  if (!force && overviewState.chatId === chatId && Date.now() - overviewState.docsAt < OVERVIEW_DOCS_TTL_MS) return;
  overviewState.chatId = chatId;
  overviewState.docsAt = Date.now();
  try {
    var data = await apiJson('/api/session-folder/docs?session=' + encodeURIComponent(chatId));
    if (overviewChatId() === chatId) overviewState.docs = (data && Array.isArray(data.docs)) ? data.docs : [];
  } catch (e) { overviewState.docs = []; }
}

async function overviewLoadProcesses() {
  var chatId = overviewChatId();
  if (!chatId) { overviewState.processes = []; return; }
  try {
    var data = await apiJson('/api/session-folder/processes?session=' + encodeURIComponent(chatId));
    if (overviewChatId() === chatId) overviewState.processes = (data && Array.isArray(data.processes)) ? data.processes : [];
  } catch (e) { overviewState.processes = []; }
}

function overviewRefresh() {
  if (overviewState.doc || overviewState.file) return;
  if (overviewState.process) overviewLoadProcess();
  if (overviewState.context && overviewState.context.meter !== (window.lastContextStatus || null)) overviewLoadContext();
  overviewPlanTick();
  overviewLoadProcesses().then(renderOverview);
}

async function overviewLoadProcess() {
  var open = overviewState.process;
  if (!open) return;
  var chatId = overviewChatId();
  var detail;
  try {
    detail = await apiJson('/api/session-folder/processes/' + encodeURIComponent(open.id) + '?session=' + encodeURIComponent(chatId));
  } catch (e) { detail = { id: open.id, missing: true }; }
  if (overviewState.process !== open) return;
  open.detail = detail && detail.id ? detail : { id: open.id, missing: true };
  renderOverview();
}

function overviewOpenContext() {
  overviewState.doc = null;
  overviewState.file = null;
  overviewState.context = { status: null, opened: {}, meter: null, asked: 0, answered: 0, failed: 0 };
  renderOverview();
  return overviewLoadContext();
}

// The open Context detail's numbers, read again when the meter has moved.
// Answers may cross: one asked before the one on screen is dropped. A question
// that failed (`failed`: the last one that did) takes no numbers off the screen
// and keeps none from it, and opening the Overview again asks once more. A chat
// the server does not hold yet (404: nothing was sent in it) has no reading,
// which is no fault.
async function overviewLoadContext() {
  var open = overviewState.context;
  var turn = ++open.asked;
  open.meter = window.lastContextStatus || null;
  var question = overviewPlanAsked();
  var status;
  try {
    var res = await apiFetch('/api/sessions/' + encodeURIComponent(overviewChatId()) + '/context?detail=1', overviewPlanZone());
    var body = await res.json();
    status = res.status === 404 ? { known: false } : body;
    overviewPlanAnswered(question, body);
  } catch (e) { status = null; }
  if (overviewState.context !== open || turn < open.answered) return;
  if (status && typeof status.known === 'boolean') {
    open.answered = turn;
    open.status = status;
  } else {
    open.failed = Math.max(open.failed, turn);
    open.status = open.answered ? open.status : { known: false, failed: true };
  }
  renderOverview();
  if (open.meter !== (window.lastContextStatus || null)) overviewLoadContext();
}

function overviewToggleContext() {
  if (!overviewState.context) { overviewOpenContext(); return; }
  overviewState.context = null;
  renderOverview();
}

async function overviewStopProcess(id) {
  try {
    await apiPost('/api/session-folder/processes/' + encodeURIComponent(id) + '/stop?session=' + encodeURIComponent(overviewChatId()), {});
  } catch (e) { /* the refresh shows whether it ended */ }
  overviewLoadProcess();
}

// Open the panel on a file a card named, at `line` (to `endLine`).
async function overviewShowFile(path, line, endLine) {
  overviewShowPanel();
  overviewCloseDetail();
  var open = { path: path, line: line, endLine: endLine, data: null };
  overviewState.file = open;
  renderOverview();
  try {
    var data = await apiJson('/api/session-folder/file?session=' + encodeURIComponent(overviewChatId()) + '&path=' + encodeURIComponent(path));
    open.data = data && typeof data.text === 'string' ? data : { error: (data && data.error) || 'Could not read this file' };
  } catch (e) { open.data = { error: 'Could not read this file' }; }
  if (overviewState.file !== open) return;
  renderOverview();
  var row = document.querySelector('#overview-content [data-ovf-line="' + (Number(line) || 1) + '"]');
  if (row && line) row.scrollIntoView({ block: 'center' });
}

// The owner's messages on screen, for Contents: what they said and when.
function overviewUserMessages() {
  return Array.prototype.map.call(document.querySelectorAll('#messages .msg.user'), function (el, i) {
    var body = el.querySelector('.msg-body');
    var time = el.querySelector('.msg-time');
    return { index: i, text: body ? body.textContent : '', time: time ? time.textContent : '' };
  });
}

function overviewCloseDetail() {
  overviewState.contents = false;
  overviewState.file = null;
  overviewState.doc = null;
  overviewState.process = null;
  overviewState.context = null;
}

async function overviewOpenDoc(path) {
  var chatId = overviewChatId();
  var text = null;
  try {
    var data = await apiJson('/api/session-folder/doc?session=' + encodeURIComponent(chatId) + '&path=' + encodeURIComponent(path));
    text = data && typeof data.text === 'string' ? data.text : null;
  } catch (e) { /* shown as unreadable */ }
  overviewCloseDetail();
  overviewState.doc = { path: path, text: text };
  renderOverview();
}

function renderOverview() {
  var body = document.getElementById('overview-content');
  if (!body) return;
  if (overviewState.doc) { body._html = ''; body.innerHTML = overviewDocHtml(overviewState.doc); return; }
  if (overviewState.file) { body._html = ''; body.innerHTML = overviewFileHtml(overviewState.file.data, overviewState.file); return; }
  var st = overviewState;
  var open = {
    context: st.context ? overviewContextHtml(st.context.status, st.context.opened) : '',
    contents: st.contents ? overviewContentsHtml(overviewUserMessages()) : '',
    processId: st.process ? st.process.id : '',
    process: st.process ? overviewProcessHtml(st.process.detail, Date.now()) : '',
  };
  var feeds = typeof visibleAgentFeeds === 'function' ? visibleAgentFeeds() : (typeof agentFeedsData !== 'undefined' ? agentFeedsData : {});
  var files = typeof _chatChangeEvents === 'function' ? _chatChangeEvents() : [];
  var changes = { files: files.length, added: files.reduce(function (n, f) { return n + f.added; }, 0), removed: files.reduce(function (n, f) { return n + f.removed; }, 0) };
  var html = overviewHtml({ open: open, asked: document.querySelectorAll('#messages .msg.user').length, changes: changes, work: overviewWork(feeds, Date.now(), overviewTurn(overviewChatId())), docs: overviewState.docs, context: window.lastContextStatus || null, plan: overviewPlanSection(overviewPlan.data, Date.now(), overviewPlan.open), processes: overviewChatId() === overviewState.chatId ? overviewState.processes : [] });
  // The 2-second refresh redraws only when something changed, so an open
  // dropdown keeps its scroll and a selection in it survives.
  if (body._html === html) return;
  // The row the keyboard is on is drawn anew: it stays the one in focus.
  var at = body.contains(document.activeElement) ? document.activeElement : null;
  var again = !at ? '' : at.hasAttribute('data-overview-context') ? '[data-overview-context]'
    : at.hasAttribute('data-overview-plan') ? '[data-overview-plan]'
    : at.hasAttribute('data-overview-part') ? '[data-overview-part="' + at.getAttribute('data-overview-part') + '"]' : '';
  body._html = html;
  body.innerHTML = html;
  var row = again && body.querySelector(again);
  if (row) row.focus({ preventScroll: true });
}

// Pure: the document a live chat event asks to be opened, or ''.
function overviewDocToOpen(ev) {
  var w = ev && ev.type === 'tool_end' && ev.toolName === 'wrap_up' && ev.metadata && ev.metadata.wrapUp;
  return w && typeof w.open === 'string' ? w.open : '';
}

function overviewShowPanel() {
  if (typeof agentFeedsOpen !== 'undefined' && !agentFeedsOpen && typeof toggleAgentFeeds === 'function') toggleAgentFeeds();
  if (typeof switchSidePanelTab === 'function') switchSidePanelTab('overview');
}

// Open the panel on the Overview, showing `path`.
function overviewShowDoc(path) {
  overviewShowPanel();
  overviewOpenDoc(path);
}

if (typeof window !== 'undefined' && window.ChatStreamStore && typeof ChatStreamStore.subscribeAll === 'function') {
  ChatStreamStore.subscribeAll(function (sessionId, _entry, ev) {
    var path = overviewDocToOpen(ev);
    if (path && sessionId === overviewChatId()) overviewShowDoc(path);
  });
}

window.laxOverview = {
  showDoc: overviewShowDoc,
  showFile: overviewShowFile,
  // The context reading under the composer opens what fills it (chat-status-bar-indicators.js).
  showContext: function () { overviewShowPanel(); overviewCloseDetail(); overviewOpenContext(); },
  refresh: function () { if (overviewState.timer) overviewRefresh(); },
  onTabShown: function () {
    if (overviewState.context && overviewState.context.failed > overviewState.context.answered) overviewLoadContext();
    overviewPlanShown();
    overviewLoadDocs(false).then(overviewRefresh);
    renderOverview();
    if (!overviewState.timer) overviewState.timer = setInterval(overviewRefresh, OVERVIEW_REFRESH_MS);
  },
  onTabHidden: function () {
    if (overviewState.timer) { clearInterval(overviewState.timer); overviewState.timer = 0; }
  },
  onChatChanged: function () {
    overviewCloseDetail();
    overviewPlanForget();
    if (!overviewState.timer) return;
    overviewLoadPlan();
    overviewLoadDocs(true).then(renderOverview);
  },
  // The chat on screen may run on another plan now (chat-ws-handler-misc.js).
  onModelChanged: function () {
    overviewPlanForget();
    if (overviewState.timer) { overviewLoadPlan(); renderOverview(); }
  },
};

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    // A path a tool card or a diff names (chat-tool-call-view.js, chat-file-changes.js).
    var fileLink = t.closest('[data-open-file]');
    if (fileLink) {
      e.preventDefault();
      e.stopPropagation();
      overviewShowFile(fileLink.getAttribute('data-open-file'), Number(fileLink.getAttribute('data-line')) || 0, Number(fileLink.getAttribute('data-end-line')) || 0);
      return;
    }
    var docBtn = t.closest('[data-overview-doc]');
    if (docBtn) { overviewOpenDoc(docBtn.getAttribute('data-overview-doc')); return; }
    if (t.closest('[data-overview-back]')) { overviewCloseDetail(); renderOverview(); return; }
    var stop = t.closest('[data-overview-stop]');
    if (stop) { stop.disabled = true; overviewStopProcess(stop.getAttribute('data-overview-stop')); return; }
    if (t.closest('[data-overview-context]')) { overviewToggleContext(); return; }
    var part = t.closest('[data-overview-part]');
    if (part && overviewState.context) {
      var partId = part.getAttribute('data-overview-part');
      overviewState.context.opened[partId] = !overviewState.context.opened[partId];
      renderOverview();
      return;
    }
    // A click elsewhere closes it; not one on the meter that opens it.
    if (overviewState.context && !t.closest('#overview-content') && !t.closest('#context-bar')) overviewToggleContext();
    if (t.closest('[data-overview-contents]')) { overviewState.contents = !overviewState.contents; renderOverview(); return; }
    var jump = t.closest('[data-overview-jump]');
    if (jump) {
      var msg = document.querySelectorAll('#messages .msg.user')[Number(jump.getAttribute('data-overview-jump'))];
      if (msg) { msg.scrollIntoView({ block: 'start', behavior: 'smooth' }); msg.classList.add('msg-jumped'); setTimeout(function () { msg.classList.remove('msg-jumped'); }, 1600); }
      return;
    }
    if (t.closest('[data-overview-changes]') && typeof openChatFileChanges === 'function') { openChatFileChanges(); return; }
    var proc = t.closest('[data-overview-process]');
    if (proc) {
      var pid = proc.getAttribute('data-overview-process');
      var same = overviewState.process && overviewState.process.id === pid;
      overviewState.process = same ? null : { id: pid, detail: null };
      renderOverview();
      if (!same) overviewLoadProcess();
      return;
    }
    var job = t.closest('[data-overview-job]');
    if (job && typeof openClaimJob === 'function') openClaimJob(job.getAttribute('data-overview-job'));
  });
  document.addEventListener('keydown', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t || e.defaultPrevented) return;
    if ((e.key === 'Enter' || e.key === ' ') && t.matches('[data-overview-context]')) { e.preventDefault(); overviewToggleContext(); return; }
    // Escape in a field is that field's.
    if (e.key === 'Escape' && overviewState.context && !t.closest('input, textarea, select, [contenteditable="true"]')) { e.preventDefault(); overviewToggleContext(); }
  });
}
