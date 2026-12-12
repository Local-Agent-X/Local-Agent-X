// ── Side panel: Overview ──
//
// The right panel's first view: what the chat on screen is doing now (its
// live build or job), its project's plan and spec to read, how much of its
// context is used, and its background work. A summary over what other parts
// already keep, so it adds no state of its own beyond the open document:
//   agentFeedsData / visibleAgentFeeds   chat-agent-feeds*.js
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
// time: esc, md, apiJson, apiPost (shared.js), activeChat, isTerminalStatus,
// formatTokens, jobElapsedLabel (chat-agent-feeds*.js), overviewContextHtml,
// overviewProcessHtml (side-overview-detail.js).

var OVERVIEW_REFRESH_MS = 2000;
var OVERVIEW_DOCS_TTL_MS = 15000;
// The documents a /greenfield project's owner reads first, in this order.
var OVERVIEW_DOC_ORDER = ['spec/plan.md', 'spec/product.md', 'spec/constitution.md', 'spec/ledger.md', 'spec/build-state.md'];

// `doc`, `process` ({ id, detail }) and `context` ({ breakdown }): the detail
// open in place of the Overview, at most one.
var overviewState = { chatId: '', docs: [], docsAt: 0, doc: null, process: null, context: null, timer: 0, processes: [] };

function overviewLabel(rec) {
  return String((rec && (rec.name || rec.id)) || '').replace(/^Worker: /, '');
}

// Pure: the chat's live work. `now`: the root job still running (a build, a
// delegated task), with the worker it is on; `background`: every live record.
function overviewWork(feeds, now) {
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
    now: root ? { id: root.id, title: overviewLabel(root), on: worker ? overviewLabel(worker) : '', elapsed: jobElapsedLabel(root.startedAt, 0, now), tokens: tokens } : null,
    background: live.map(function (r) { return { id: r.id, title: overviewLabel(r), status: r.status }; }),
  };
}

// Pure: the documents in reading order: the known ones first, then the rest by name.
function overviewSortDocs(docs) {
  var rank = function (p) { var i = OVERVIEW_DOC_ORDER.indexOf(p); return i < 0 ? OVERVIEW_DOC_ORDER.length : i; };
  return (docs || []).slice().sort(function (a, b) { return rank(a.path) - rank(b.path) || String(a.path).localeCompare(String(b.path)); });
}

function overviewSection(label, body) {
  return '<div class="overview-section"><div class="overview-label">' + esc(label) + '</div>' + body + '</div>';
}

// Pure: a running program's line: its command, cut to what fits.
function overviewProcessTitle(p) {
  var cmd = String((p && p.command) || '').replace(/\s+/g, ' ').trim();
  return cmd.length > 70 ? cmd.slice(0, 69) + '…' : cmd;
}

// Pure: the Overview. `view` = { work, docs, context, processes }.
function overviewHtml(view) {
  var v = view || {};
  var w = v.work || { now: null, background: [] };
  var now = w.now
    ? '<div class="overview-open" data-overview-job="' + esc(w.now.id) + '" title="Open in Agents">' +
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
  var context = '<div class="overview-open" data-overview-context title="What the context is spent on">' + (c && c.maxTokens
    ? '<div class="overview-row"><span>' + Math.round(c.percentage || 0) + '% used</span><span class="overview-muted">' +
        esc(formatTokens(c.usedTokens || 0)) + ' / ' + esc(formatTokens(c.maxTokens)) + '</span></div>' +
      '<div class="overview-bar"><i style="width:' + Math.min(100, Math.max(0, Math.round(c.percentage || 0))) + '%"></i></div>'
    : '<div class="overview-muted">Not measured yet</div>') + '</div>';
  var procs = (v.processes || []).map(function (p) { return { id: p.id, title: overviewProcessTitle(p), process: true }; });
  var bgAll = w.background.concat(procs);
  var bg = bgAll.length
    ? bgAll.slice(0, 8).map(function (b) {
        var attr = b.process ? 'data-overview-process' : 'data-overview-job';
        var tip = b.process ? 'Open: the whole command, its output and Stop' : 'Open in Agents';
        return '<div class="overview-row overview-open" ' + attr + '="' + esc(b.id) + '" title="' + esc(tip) + '"><span class="overview-dot"></span><span class="overview-bg-title">' + esc(b.title) + '</span></div>';
      }).join('')
    : '<div class="overview-muted">No background work</div>';
  return overviewSection('Now', now) + overviewSection('Plan and spec', docList) + overviewSection('Context', context) + overviewSection('Background', bg);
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
  if (overviewState.process) { overviewLoadProcess(); return; }
  if (overviewState.doc || overviewState.context) return;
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

async function overviewOpenContext() {
  var open = { breakdown: null };
  overviewState.context = open;
  renderOverview();
  var status = window.lastContextStatus || null;
  var q = '?session=' + encodeURIComponent(overviewChatId()) + (status && status.maxTokens ? '&window=' + encodeURIComponent(status.maxTokens) : '');
  try { open.breakdown = await apiJson('/api/session-folder/context' + q); } catch (e) { open.breakdown = { parts: [], tools: [], messages: 0 }; }
  if (overviewState.context === open) renderOverview();
}

async function overviewStopProcess(id) {
  try {
    await apiPost('/api/session-folder/processes/' + encodeURIComponent(id) + '/stop?session=' + encodeURIComponent(overviewChatId()), {});
  } catch (e) { /* the refresh shows whether it ended */ }
  overviewLoadProcess();
}

function overviewCloseDetail() {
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
  if (overviewState.doc) { body.innerHTML = overviewDocHtml(overviewState.doc); return; }
  if (overviewState.process) { body.innerHTML = overviewProcessHtml(overviewState.process.detail, Date.now()); return; }
  if (overviewState.context) { body.innerHTML = overviewContextHtml(window.lastContextStatus || null, overviewState.context.breakdown); return; }
  var feeds = typeof visibleAgentFeeds === 'function' ? visibleAgentFeeds() : (typeof agentFeedsData !== 'undefined' ? agentFeedsData : {});
  body.innerHTML = overviewHtml({ work: overviewWork(feeds, Date.now()), docs: overviewState.docs, context: window.lastContextStatus || null, processes: overviewChatId() === overviewState.chatId ? overviewState.processes : [] });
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
  // The context reading under the composer opens what fills it (chat-status-bar-indicators.js).
  showContext: function () { overviewShowPanel(); overviewCloseDetail(); overviewOpenContext(); },
  refresh: function () { if (overviewState.timer) overviewRefresh(); },
  onTabShown: function () {
    overviewLoadDocs(false).then(overviewRefresh);
    renderOverview();
    if (!overviewState.timer) overviewState.timer = setInterval(overviewRefresh, OVERVIEW_REFRESH_MS);
  },
  onTabHidden: function () {
    if (overviewState.timer) { clearInterval(overviewState.timer); overviewState.timer = 0; }
  },
  onChatChanged: function () {
    overviewCloseDetail();
    if (overviewState.timer) overviewLoadDocs(true).then(renderOverview);
  },
};

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var docBtn = t.closest('[data-overview-doc]');
    if (docBtn) { overviewOpenDoc(docBtn.getAttribute('data-overview-doc')); return; }
    if (t.closest('[data-overview-back]')) { overviewCloseDetail(); renderOverview(); return; }
    var stop = t.closest('[data-overview-stop]');
    if (stop) { stop.disabled = true; overviewStopProcess(stop.getAttribute('data-overview-stop')); return; }
    if (t.closest('[data-overview-context]')) { overviewOpenContext(); return; }
    var proc = t.closest('[data-overview-process]');
    if (proc) {
      overviewCloseDetail();
      overviewState.process = { id: proc.getAttribute('data-overview-process'), detail: null };
      renderOverview();
      overviewLoadProcess();
      return;
    }
    var job = t.closest('[data-overview-job]');
    if (job && typeof openClaimJob === 'function') openClaimJob(job.getAttribute('data-overview-job'));
  });
}
