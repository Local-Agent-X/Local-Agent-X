// ── Side panel: Overview details ──
//
// What opens when an Overview row is clicked (side-overview.js holds the
// state, the fetching and the clicks). Context, Background and Contents drop
// down under their row; a file takes the panel, with the way back:
//   Context     what the context is spent on, part by part, as the phone
//               shows it, and under a part its finer split: the messages by
//               kind, the tool results by tool (GET /api/sessions/<id>/context).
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

function overviewDetailHead(title) {
  return '<div class="overview-doc-head"><button type="button" class="artifact-filter" data-overview-back>&#8592; Overview</button>' +
    '<span class="overview-doc-path">' + esc(title) + '</span></div>';
}

// Tool results are listed by the tools that take the most; the rest as one line.
var OVERVIEW_TOP_TOOLS = 8;

function overviewWindowShare(tokens, max) {
  return (max > 0 ? (tokens / max) * 100 : 0).toFixed(1) + '%';
}

// Pure: the finer rows under a part: [{ label, count, tokens }].
function overviewPartDetail(rows) {
  var top = rows.slice(0, OVERVIEW_TOP_TOOLS);
  var rest = rows.slice(OVERVIEW_TOP_TOOLS);
  if (rest.length) top.push({ label: rest.length + ' more', count: rest.reduce(function (n, r) { return n + r.count; }, 0), tokens: rest.reduce(function (n, r) { return n + r.tokens; }, 0) });
  return top;
}

// Pure: the Context detail. `status` = GET /api/sessions/<id>/context?detail=1,
// or null while it is read; `opened` = the parts whose finer split is showing.
// The same numbers and words as the phone's context sheet: the parts are the
// server's (context-manager/context-breakdown.ts), only the free space is
// worked out here. No breakdown, then the total alone.
function overviewContextHtml(status, opened) {
  if (!status) return '<div class="overview-section"><div class="overview-muted">Reading this chat&#8230;</div></div>';
  if (!status.known) return '<div class="overview-section"><div class="overview-muted">' + (status.failed ? 'Could not read this chat&#8217;s context' : 'Not measured yet. It is with this chat&#8217;s next reply.') + '</div></div>';
  var max = Number(status.maxTokens) || 0;
  var used = Number(status.usedTokens) || 0;
  var free = Math.max(0, max - used);
  var parts = status.breakdown || [];
  var whole = Math.max(max, used, 1);
  var segments = parts.length ? parts : [{ id: 'used', tokens: used }];
  var total = Math.round(Number(status.percentage) || 0) + '% used, ' + formatTokens(used) + ' of ' + formatTokens(max) + ' tokens';
  var head = '<div class="overview-ctx-total">' + esc(total) + '</div>' +
    '<div class="overview-ctx-bar" role="img" aria-label="' + esc(total) + '">' + segments.map(function (p) {
      return '<i class="ctx-part" data-ctx-part="' + esc(p.id) + '" style="width:' + ((p.tokens / whole) * 100).toFixed(2) + '%"></i>';
    }).join('') + '</div>';
  if (!parts.length) return '<div class="overview-section">' + head + '</div>';
  // Together, so a narrow panel moves both under a long name, not one of them.
  var figures = function (tokens) {
    return '<span class="overview-ctx-figures"><span class="overview-muted">' + esc(formatTokens(tokens)) + ' tokens</span><span class="overview-ctx-share">' + overviewWindowShare(tokens, max) + '</span></span>';
  };
  var row = function (id, label, tokens, extra) {
    return '<i class="ctx-part ctx-swatch" data-ctx-part="' + esc(id) + '" aria-hidden="true"></i><span>' + esc(label) + '</span>' + (extra || '') + figures(tokens);
  };
  var rows = parts.map(function (p) {
    var finer = overviewPartDetail((status.detail || {})[p.id] || []);
    if (!finer.length) return '<li><div class="overview-row overview-ctx-row">' + row(p.id, p.label, p.tokens) + '</div></li>';
    var open = !!(opened && opened[p.id]);
    return '<li class="overview-drop-row' + (open ? ' open' : '') + '"><button type="button" class="overview-row overview-ctx-row" data-overview-part="' + esc(p.id) + '" aria-expanded="' + open + '">' +
      row(p.id, p.label, p.tokens, overviewChevron()) + '</button>' + (open ? '<ul class="overview-ctx-finer">' + finer.map(function (r) {
        return '<li class="overview-row"><span class="overview-ctx-name">' + esc(r.label) + '</span>' + (r.count ? '<span class="overview-count" title="How many">&#215;' + r.count + '</span>' : '') + figures(r.tokens) + '</li>';
      }).join('') + '</ul>' : '') + '</li>';
  }).join('');
  return '<div class="overview-section">' + head + '<ul class="overview-ctx-parts" aria-label="What the context is spent on">' + rows +
    '<li><div class="overview-row overview-ctx-row">' + row('free', 'Free space', free) + '</div></li></ul>' +
    '<div class="overview-muted">Parts are estimated.</div></div>';
}

// Pure: one program's detail. `p` from the route, null while loading, or
// { id, missing: true } once it is gone.
function overviewProcessHtml(p, now) {
  if (!p) return '<div class="overview-section"><div class="overview-muted">Reading this program&#8230;</div></div>';
  if (p.missing) return '<div class="overview-section"><div class="overview-muted">This program has ended and is no longer kept.</div></div>';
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
  return overviewSection('Command', '<pre class="overview-output overview-command">' + esc(p.command) + '</pre>' + facts + stop) +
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
  if (!items || !items.length) return '<div class="overview-section"><div class="overview-muted">No messages in this chat yet</div></div>';
  return '<div class="overview-section">' + items.map(function (it) {
    var line = String(it.text || '').replace(/\s+/g, ' ').trim();
    return '<button type="button" class="overview-doc overview-toc" data-overview-jump="' + Number(it.index) + '" title="' + esc(line.slice(0, 400)) + '">' +
      '<span class="overview-toc-text">' + esc(line.slice(0, 140) || '(attachment)') + '</span>' +
      (it.time ? '<span class="overview-muted">' + esc(it.time) + '</span>' : '') + '</button>';
  }).join('') + '</div>';
}
