// ── Side panel: Overview details ──
//
// What opens when an Overview row is clicked (side-overview.js holds the
// state, the fetching and the clicks):
//   Context     what the context is spent on: the instructions and tool list
//               the request carries, the earlier-chat summary, the owner's
//               messages, replies, tool calls and tool results, and the tools
//               whose results take the most (GET /api/session-folder/context).
//   Background  a program the chat started: its whole command, where it runs,
//               how long, the end of what it printed, and Stop
//               (GET/POST /api/session-folder/processes/<id>).
//   Contents    the chat's own messages, each a jump to where it was said.
//   File        a file a tool card named, at the line it read or changed
//               (GET /api/session-folder/file).
// The meter said "20% used" and the row a cut-off command, and clicking either
// did nothing (2026-12-11).
//
// Pure HTML. External deps at call time: esc (shared.js), formatTokens
// (chat-agent-feeds-render.js), jobElapsedLabel (chat-agent-feeds-jobs.js).

var OVERVIEW_CONTEXT_PARTS = [
  { key: 'base', label: 'Instructions and tools', hint: 'The system prompt, the tool list and memory, sent with every request' },
  { key: 'summary', label: 'Summary of the earlier chat', hint: 'What compaction kept of the older messages' },
  { key: 'user', label: 'Your messages', hint: 'What you wrote, with any recalled notes attached' },
  { key: 'replies', label: 'Replies', hint: 'What the agent wrote back' },
  { key: 'toolCalls', label: 'Tool calls', hint: 'The calls the agent made, with their arguments' },
  { key: 'toolResults', label: 'Tool results', hint: 'What the tools returned: files read, command output, pages' },
];

function overviewDetailHead(title) {
  return '<div class="overview-doc-head"><button type="button" class="artifact-filter" data-overview-back>&#8592; Overview</button>' +
    '<span class="overview-doc-path">' + esc(title) + '</span></div>';
}

function overviewShare(tokens, total) {
  return total > 0 ? Math.round((tokens / total) * 100) : 0;
}

// Pure: the parts in display order, with "Instructions and tools" as the rest
// of the measured total. `status` is the meter's last reading (or null);
// `breakdown` = { parts, tools, messages } from the route (or null while loading).
function overviewContextParts(status, breakdown) {
  var parts = (breakdown && breakdown.parts) || [];
  var conversation = parts.reduce(function (n, p) { return n + (Number(p.tokens) || 0); }, 0);
  var measured = status && status.usedTokens ? Number(status.usedTokens) : 0;
  var total = Math.max(measured, conversation);
  var byKey = {};
  parts.forEach(function (p) { byKey[p.key] = p; });
  var rows = OVERVIEW_CONTEXT_PARTS.map(function (d) {
    var tokens = d.key === 'base' ? Math.max(0, measured - conversation) : (byKey[d.key] ? Number(byKey[d.key].tokens) || 0 : 0);
    var count = d.key === 'base' ? 0 : (byKey[d.key] ? Number(byKey[d.key].count) || 0 : 0);
    return { key: d.key, label: d.label, hint: d.hint, tokens: tokens, count: count, share: overviewShare(tokens, total) };
  }).filter(function (r) { return r.tokens > 0; });
  return { total: total, measured: measured > 0, rows: rows };
}

// Pure: the Context detail.
function overviewContextHtml(status, breakdown) {
  var head = overviewDetailHead('Context');
  if (!breakdown) return head + '<div class="overview-section"><div class="overview-muted">Reading this chat&#8230;</div></div>';
  var view = overviewContextParts(status, breakdown);
  var s = status || {};
  var summary = view.measured && s.maxTokens
    ? '<div class="overview-row"><span>' + Math.round(s.percentage || 0) + '% used</span><span class="overview-muted">' +
        esc(formatTokens(s.usedTokens)) + ' / ' + esc(formatTokens(s.maxTokens)) + '</span></div>' +
      '<div class="overview-bar"><i style="width:' + Math.min(100, Math.max(0, Math.round(s.percentage || 0))) + '%"></i></div>'
    : '<div class="overview-muted">Not measured yet: the split below is an estimate of the conversation alone</div>';
  var rows = view.rows.length
    ? view.rows.map(function (r) {
        return '<div class="overview-part" title="' + esc(r.hint) + '">' +
          '<div class="overview-row"><span>' + esc(r.label) + (r.count ? ' <span class="overview-count">' + r.count + '</span>' : '') + '</span>' +
          '<span class="overview-muted">' + esc(formatTokens(r.tokens)) + ' · ' + r.share + '%</span></div>' +
          '<div class="overview-bar overview-bar-thin"><i style="width:' + r.share + '%"></i></div></div>';
      }).join('')
    : '<div class="overview-muted">Nothing in this chat yet</div>';
  var tools = (breakdown.tools || []).slice(0, 8);
  var toolRows = tools.length
    ? overviewSection('Tool results by tool', tools.map(function (t) {
        return '<div class="overview-row"><span class="overview-tool-name">' + esc(t.name) + '</span>' +
          '<span class="overview-muted">' + t.calls + (t.calls === 1 ? ' call' : ' calls') + ' · ' + esc(formatTokens(t.tokens)) + '</span></div>';
      }).join(''))
    : '';
  return head + overviewSection('Used', summary) + overviewSection('Spent on', rows) + toolRows +
    '<div class="overview-section"><div class="overview-muted">The total is what the model last reported; the split is estimated from ' +
    (breakdown.messages || 0) + ' message' + (breakdown.messages === 1 ? '' : 's') + ' the model is sent. Older tool output may already be shortened.</div></div>';
}

// Pure: one program's detail. `p` from the route, null while loading, or
// { id, missing: true } once it is gone.
function overviewProcessHtml(p, now) {
  var head = overviewDetailHead('Background program');
  if (!p) return head + '<div class="overview-section"><div class="overview-muted">Reading this program&#8230;</div></div>';
  if (p.missing) return head + '<div class="overview-section"><div class="overview-muted">This program has ended and is no longer kept.</div></div>';
  var done = p.exitedAt != null;
  var facts = [
    ['Running for', done ? '' : jobElapsedLabel(p.startedAt, 0, now)],
    ['Ran for', done ? jobElapsedLabel(p.startedAt, p.exitedAt, now) : ''],
    ['Exit code', done && p.exitCode != null ? String(p.exitCode) : ''],
    ['Folder', p.cwd || ''],
    ['Process id', p.pid ? String(p.pid) : ''],
  ].filter(function (f) { return f[1]; }).map(function (f) {
    return '<div class="overview-row"><span class="overview-muted overview-fact">' + esc(f[0]) + '</span><span class="overview-fact-value">' + esc(f[1]) + '</span></div>';
  }).join('');
  var stop = done ? '' : '<button type="button" class="artifact-filter overview-stop" data-overview-stop="' + esc(p.id) + '">Stop</button>';
  var out = function (label, text) {
    return text ? overviewSection(label, '<pre class="overview-output">' + esc(text) + '</pre>') : '';
  };
  return head +
    overviewSection('Command', '<pre class="overview-output overview-command">' + esc(p.command) + '</pre>' + facts + stop) +
    (out('Output, last lines', p.output) || overviewSection('Output', '<div class="overview-muted">Nothing printed yet</div>')) +
    out('Errors, last lines', p.errors) +
    (p.truncated ? '<div class="overview-section"><div class="overview-muted">Older output was dropped to keep memory bounded.</div></div>' : '');
}

var OVERVIEW_FILE_WINDOW = 4000;

// Pure: a file a card named, numbered, the lines `line`..`endLine` marked.
// `f` = { path, text, truncated } from the route, { error } when refused, or
// null while loading. Shows OVERVIEW_FILE_WINDOW lines around `line`.
function overviewFileHtml(f, req) {
  var head = overviewDetailHead(req.path);
  if (!f) return head + '<div class="overview-section"><div class="overview-muted">Reading this file&#8230;</div></div>';
  if (f.error || typeof f.text !== 'string') return head + '<div class="overview-section"><div class="overview-muted">' + esc(f.error || 'Could not read this file') + '</div></div>';
  var lines = f.text.split(/\r?\n/);
  var at = Math.max(1, Math.min(Number(req.line) || 1, lines.length));
  var end = Math.max(at, Math.min(Number(req.endLine) || at, lines.length));
  var from = Math.max(1, at - Math.floor(OVERVIEW_FILE_WINDOW / 4));
  var to = Math.min(lines.length, from + OVERVIEW_FILE_WINDOW - 1);
  var rows = [];
  for (var n = from; n <= to; n++) {
    var mark = req.line && n >= at && n <= end ? ' marked' : '';
    rows.push('<div class="ovf-line' + mark + '" data-ovf-line="' + n + '"><span class="ovf-no">' + n + '</span><span class="ovf-code">' + esc(lines[n - 1]) + '</span></div>');
  }
  var note = (from > 1 ? lines.length + ' lines; showing ' + from + '-' + to : '') + (f.truncated ? (from > 1 ? '. ' : '') + 'The file is longer than the view reads.' : '');
  return head + (note ? '<div class="overview-section"><div class="overview-muted">' + esc(note) + '</div></div>' : '') +
    '<div class="ovf-body">' + rows.join('') + '</div>';
}

// Pure: the chat's contents: one line per message the owner sent, newest
// last, each a jump to it. `items` = [{ index, text, time }]. A long chat had
// no way to find a part of it but scrolling (2026-12-11).
function overviewContentsHtml(items) {
  var head = overviewDetailHead('Contents');
  if (!items || !items.length) return head + '<div class="overview-section"><div class="overview-muted">No messages in this chat yet</div></div>';
  return head + '<div class="overview-section">' + items.map(function (it) {
    var line = String(it.text || '').replace(/\s+/g, ' ').trim();
    return '<button type="button" class="overview-doc overview-toc" data-overview-jump="' + Number(it.index) + '" title="' + esc(line.slice(0, 400)) + '">' +
      '<span class="overview-toc-text">' + esc(line.slice(0, 140) || '(attachment)') + '</span>' +
      (it.time ? '<span class="overview-muted">' + esc(it.time) + '</span>' : '') + '</button>';
  }).join('') + '</div>';
}
