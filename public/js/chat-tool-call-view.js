// ── Chat tool card: the call itself ──
//
// What an opened tool card shows above its result: the call as the agent made
// it (a shell command whole, an edit as a diff, the file and lines read, the
// pattern searched, the address fetched), how long it has run or ran, Copy,
// a running command's live output and "Run in background", and "Show all
// output" for a result the chat stream cut. A card showed a 50-character
// summary and the first 200 characters of the result; the command, the edit
// and the rest of the output were nowhere (2026-12-11).
//
//   GET  /api/chat-tool-call?session&call     the whole result (routes/chat-tool-call.ts)
//   POST /api/chat-tool-call/background       every command the chat waits on moves to the background
//
// Pure HTML: toolCallInput(name, args), toolCallViewHtml(view). The renderer
// (chat-render-artifacts.js) calls decorateToolCard per card on each paint.
// External deps at call time: esc, apiJson, apiPost (shared.js), activeChat,
// formatElapsed (chat-turn-flow.js).

var TOOL_SHELL_NAMES = { bash: 1, powershell: 1, process_start: 1 };
var TOOL_INPUT_MAX = 20000;

function toolArgsObject(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args === 'string' && args.trim()) { try { var o = JSON.parse(args); return o && typeof o === 'object' ? o : { input: args }; } catch (e) { return { input: args }; } }
  return {};
}

// Pure: "- old" / "+ new" lines of an edit, as { sign, text }.
function toolEditDiff(oldText, newText) {
  var lines = [];
  String(oldText || '').split('\n').forEach(function (t) { lines.push({ sign: '-', text: t }); });
  String(newText || '').split('\n').forEach(function (t) { lines.push({ sign: '+', text: t }); });
  return lines;
}

// Pure: the call as the agent made it: { kind: 'shell'|'diff'|'text'|'json', text, path?, diff?, copy }.
function toolCallInput(name, args) {
  var a = toolArgsObject(args);
  if (TOOL_SHELL_NAMES[name] && typeof a.command === 'string') {
    var cwd = a.cwd || a.workdir || '';
    return { kind: 'shell', text: a.command, sub: cwd ? 'in ' + cwd : '', copy: a.command };
  }
  if ((name === 'edit' || name === 'edit_lines') && typeof a.new_string === 'string') {
    var where = name === 'edit_lines' && a.start_line ? ' lines ' + a.start_line + (a.end_line ? '-' + a.end_line : '') : '';
    return { kind: 'diff', path: a.path || '', sub: where, line: Number(a.start_line) || 0, endLine: Number(a.end_line) || 0, diff: toolEditDiff(a.old_string, a.new_string), copy: a.new_string };
  }
  if (name === 'multi_edit' && Array.isArray(a.edits)) {
    var all = [];
    a.edits.forEach(function (ed, i) { if (i) all.push({ sign: ' ', text: '...' }); all = all.concat(toolEditDiff(ed && ed.old_string, ed && ed.new_string)); });
    return { kind: 'diff', path: a.path || '', sub: a.edits.length + ' edits', diff: all, copy: a.path || '' };
  }
  if (name === 'write' && typeof a.content === 'string') {
    return { kind: 'text', path: a.path || '', sub: a.content.split('\n').length + ' lines', text: a.content, copy: a.content };
  }
  if (name === 'read') {
    var range = a.offset || a.start_line ? 'from line ' + (a.offset || a.start_line) + (a.limit ? ', ' + a.limit + ' lines' : '') : '';
    var from = Number(a.offset || a.start_line) || 0;
    return { kind: 'path', path: a.path || '', sub: range, line: from, endLine: from && a.limit ? from + Number(a.limit) - 1 : 0, copy: a.path || '' };
  }
  if (name === 'grep' || name === 'glob' || name === 'structural_search') {
    var pat = a.pattern || a.query || '';
    return { kind: 'shell', text: pat, sub: a.path ? 'in ' + a.path : '', copy: pat };
  }
  if (name === 'http_request' || name === 'web_fetch') return { kind: 'shell', text: (a.method ? a.method + ' ' : '') + (a.url || ''), copy: a.url || '' };
  if (name === 'web_search' || name === 'image_search' || name === 'recall') return { kind: 'shell', text: a.query || '', copy: a.query || '' };
  var json = JSON.stringify(a, null, 2);
  return { kind: 'json', text: json === '{}' ? '' : json, copy: json };
}

// Pure: what the result's metadata says in a few words: lines read, matches,
// a page's status, a file change's size.
function toolResultFacts(name, md) {
  var m = md || {};
  var fc = m.fileChange;
  if (fc && typeof fc.added === 'number') return (fc.created ? 'created · ' : '') + '+' + fc.added + ' −' + (fc.removed || 0);
  if (typeof m.match_count === 'number') return m.match_count + (m.match_count === 1 ? ' match' : ' matches');
  if (typeof m.count === 'number' && (name === 'glob')) return m.count + (m.count === 1 ? ' file' : ' files') + (m.capped ? ' (capped)' : '');
  if (typeof m.total_lines === 'number') return (m.lines_shown ? m.lines_shown + ' of ' : '') + m.total_lines + ' lines';
  if (typeof m.status === 'number') return 'HTTP ' + m.status + (typeof m.bytes === 'number' ? ' · ' + Math.round(m.bytes / 1024) + ' KB' : '');
  return '';
}

// Pure: the diff a finished edit actually made (metadata.fileChange hunks,
// src/tools/file-change.ts), as { sign, text } lines; null when it has none.
function toolFileChangeDiff(md) {
  var hunks = md && md.fileChange && md.fileChange.hunks;
  if (!Array.isArray(hunks) || !hunks.length) return null;
  var lines = [];
  hunks.forEach(function (h, i) {
    lines.push({ sign: '@', text: '@@ line ' + (h.newStart || h.oldStart || 0) + ' @@' });
    (h.lines || []).forEach(function (l) { var s = String(l); lines.push({ sign: s.charAt(0) === '+' || s.charAt(0) === '-' ? s.charAt(0) : ' ', text: s.slice(1) }); });
    if (i === hunks.length - 1 && md.fileChange.truncated) lines.push({ sign: '@', text: '… more lines not shown' });
  });
  return lines;
}

// Pure: what a finished turn took, or '' when nothing is known.
function turnUsageLabel(t) {
  if (!t) return '';
  var parts = [];
  if (typeof t.durationMs === 'number' && t.durationMs > 0) parts.push('Worked ' + formatElapsed(t.durationMs));
  if (typeof t.tokens === 'number' && t.tokens > 0) parts.push((t.tokens >= 1000 ? (t.tokens / 1000).toFixed(1) + 'k' : t.tokens) + ' tokens');
  return parts.join(' · ');
}

// Pure: the state line. Running: "Running", and the ticker below writes the
// clock into it, so a paint does not redraw the block every second.
function toolStateHtml(v) {
  if (v.running) return '<span class="tool-io-state running" data-tool-started="' + Number(v.startedMs || 0) + '">Running</span>';
  var ms = typeof v.durationMs === 'number' ? v.durationMs : (v.startedMs && v.endedMs ? v.endedMs - v.startedMs : null);
  var took = ms != null ? ' in ' + formatElapsed(ms) : '';
  var exit = v.exitCode != null ? ' · exit ' + v.exitCode : '';
  var facts = v.facts ? ' · ' + v.facts : '';
  return '<span class="tool-io-state ' + (v.failed ? 'failed' : 'done') + '">' + (v.failed ? 'Failed' : 'Done') + took + exit + esc(facts) + '</span>';
}

function toolInputHtml(input) {
  // The path opens the file in the side panel, at the line read or changed (side-overview.js).
  var link = input.path ? '<button type="button" class="tool-io-file" title="Open ' + esc(input.path) + '" data-open-file="' + esc(input.path) + '"' +
    (input.line ? ' data-line="' + Number(input.line) + '"' : '') + (input.endLine ? ' data-end-line="' + Number(input.endLine) + '"' : '') + '>' + esc(input.path) + '</button>' : '';
  var head = input.path ? '<div class="tool-io-path">' + link + (input.sub ? ' <span>' + esc(input.sub) + '</span>' : '') + '</div>'
    : (input.sub ? '<div class="tool-io-path"><span>' + esc(input.sub) + '</span></div>' : '');
  if (input.kind === 'diff') {
    return head + '<pre class="tool-io-input tool-io-diff">' + input.diff.slice(0, 400).map(function (l) {
      if (l.sign === '@') return '<span class="gap">' + esc(l.text) + '</span>';
      return '<span class="' + (l.sign === '-' ? 'del' : l.sign === '+' ? 'add' : 'ctx') + '">' + esc(l.sign + ' ' + l.text) + '</span>';
    }).join('') + '</pre>';
  }
  if (input.kind === 'path') return head;
  return head + (input.text ? '<pre class="tool-io-input' + (input.kind === 'shell' ? ' tool-io-shell' : '') + '">' + esc(String(input.text).slice(0, TOOL_INPUT_MAX)) + '</pre>' : '');
}

// Pure: the block. `view` = { name, args, toolCallId, running, startedMs,
// endedMs, now, failed, exitCode, liveOutput, resultCut }.
function toolCallViewHtml(view) {
  var input = toolCallInput(view.name, view.args);
  var made = toolFileChangeDiff(view.metadata);
  if (made) {
    var first = view.metadata.fileChange.hunks[0] || {};
    input = { kind: 'diff', path: input.path || (view.metadata.fileChange.path || ''), sub: input.sub, line: first.newStart || 0, diff: made, copy: input.copy };
  }
  var shell = !!TOOL_SHELL_NAMES[view.name];
  var id = esc(view.toolCallId || '');
  var actions = (input.copy ? '<button type="button" class="tool-io-btn" data-tool-copy>Copy</button>' : '') +
    (view.running && view.name === 'bash' ? '<button type="button" class="tool-io-btn" data-tool-background>Run in background</button>' : '') +
    (!view.running && view.resultCut && view.toolCallId ? '<button type="button" class="tool-io-btn" data-tool-full="' + id + '">Show all output</button>' : '');
  var live = view.running && shell && view.liveOutput
    ? '<details class="tool-io-live"' + (view.liveClosed ? '' : ' open') + '><summary>Live output</summary><pre class="tool-io-input">' + esc(view.liveOutput) + '</pre></details>' : '';
  return '<div class="tool-io-bar">' + toolStateHtml(view) + '<span class="tool-io-actions">' + actions + '</span></div>' + toolInputHtml(input) + live;
}

// Fill (or refresh) the call block of `card`. `te`: the start event; `endEvt`
// its end, or null while it runs; `progress`: the tool's latest progress.
function decorateToolCard(card, te, endEvt, progress) {
  if (!card || !te) return;
  var failed = !!endEvt && (endEvt.status === 'error' || endEvt.status === 'timeout' || endEvt.allowed === false || endEvt.status === 'blocked');
  var md = (endEvt && endEvt.metadata) || {};
  var html = toolCallViewHtml({
    name: te.name, args: te.args, toolCallId: te.toolCallId, running: !endEvt, startedMs: te.startedMs, endedMs: endEvt && endEvt.endedMs,
    now: Date.now(), failed: failed, exitCode: typeof md.exitCode === 'number' ? md.exitCode : (typeof md.exit_code === 'number' ? md.exit_code : null),
    durationMs: typeof md.duration_ms === 'number' ? md.duration_ms : null, facts: endEvt ? toolResultFacts(te.name, md) : '', metadata: md,
    liveOutput: progress && (!progress.toolCallId || progress.toolCallId === te.toolCallId) ? progress.output : '',
    // Said by whoever cut the result (chat-stream-reducer.js live, the history
    // projection on reload); a guess from its length offered the button under
    // whole results and, on reload, there was no call id to read it by.
    resultCut: !!endEvt && endEvt.resultCut === true,
    liveClosed: !!(card.querySelector(':scope > .tool-io .tool-io-live') && !card.querySelector(':scope > .tool-io .tool-io-live[open]')),
  });
  var io = card.querySelector(':scope > .tool-io');
  if (!io) {
    io = document.createElement('div');
    io.className = 'tool-io';
    var header = card.querySelector(':scope > .tool-header');
    if (header && header.nextSibling) card.insertBefore(io, header.nextSibling); else card.appendChild(io);
  }
  io._copy = toolCallInput(te.name, te.args).copy || '';
  if (io._html !== html) {
    io._html = html;
    io.innerHTML = html;
    var clock = io.querySelector('.tool-io-state.running');
    if (clock && te.startedMs) clock.textContent = 'Running · ' + formatElapsed(Date.now() - te.startedMs);
  }
}

function toolCallChatId() {
  try { return (typeof activeChat !== 'undefined' && activeChat && activeChat.id) || ''; } catch (e) { return ''; }
}

async function toolCallShowFull(btn, callId) {
  var card = btn.closest('.tool-card');
  var detail = card && card.querySelector('.tool-detail');
  btn.disabled = true;
  try {
    var data = await apiJson('/api/chat-tool-call?session=' + encodeURIComponent(toolCallChatId()) + '&call=' + encodeURIComponent(callId));
    if (detail && data && typeof data.result === 'string') { detail.textContent = data.result; detail.classList.add('tool-detail-full'); btn.remove(); return; }
    btn.textContent = 'Not kept yet';
  } catch (e) { btn.textContent = 'Could not read it'; }
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest ? e.target : null;
    if (!t) return;
    var copy = t.closest('[data-tool-copy]');
    if (copy) {
      var io = copy.closest('.tool-io');
      if (io && navigator.clipboard) navigator.clipboard.writeText(io._copy || '').then(function () { copy.textContent = 'Copied'; setTimeout(function () { copy.textContent = 'Copy'; }, 1500); });
      return;
    }
    var bg = t.closest('[data-tool-background]');
    if (bg) {
      bg.disabled = true;
      bg.textContent = 'Moving…';
      apiPost('/api/chat-tool-call/background?session=' + encodeURIComponent(toolCallChatId()), {}).catch(function () { bg.disabled = false; bg.textContent = 'Run in background'; });
      return;
    }
    var full = t.closest('[data-tool-full]');
    if (full) toolCallShowFull(full, full.getAttribute('data-tool-full'));
  });
  // The running clocks tick between paints.
  setInterval(function () {
    var now = Date.now();
    document.querySelectorAll('.tool-io-state.running[data-tool-started]').forEach(function (el) {
      var at = Number(el.getAttribute('data-tool-started'));
      if (at > 0) el.textContent = 'Running · ' + formatElapsed(now - at);
    });
  }, 1000);
}
