// ── Chat: the workers a reply started ──
//
// Under a reply that started workers (agent_spawn): one card per worker, live
// while it runs: its name, status, task, time, tokens, tool uses and what it
// is doing now, with Open (its row and transcript in the Agents panel) and
// Stop. A worker showed in the chat only as a line in the folded "Agent
// activity" group; how it was doing was in the side panel alone (2026-12-11).
//
// The card is drawn from the worker's live record (agentFeedsData, kept by
// chat-agent-feeds*.js): the spawn result names its run id, which is that
// record's key (src/agents/invoke.ts runId = agentId). A ticker redraws the
// cards each second, as the reply itself repaints only on its own events.
//
// External deps at call time: esc (shared.js), agentFeedsData, jobOutcome,
// jobElapsedLabel, jobTaskStats, isTerminalStatus, openClaimJob
// (chat-agent-feeds*.js). Stop is the Agents panel's own cancel
// (data-agent-action, chat-agent-feeds-actions.js).

// Pure: the run ids the turn's agent_spawn calls started, in order.
function subagentIdsOf(toolEvents) {
  var ids = [];
  (toolEvents || []).forEach(function (t) {
    if (!t || t.type !== 'end' || t.name !== 'agent_spawn' || t.status === 'error') return;
    var m = String(t.result || '').match(/Agent spawned: ([A-Za-z0-9_.:-]+)/) || String(t.result || '').match(/\(run ([A-Za-z0-9_.:-]+)\)/);
    if (m && ids.indexOf(m[1]) < 0) ids.push(m[1]);
  });
  return ids;
}

// Pure: one worker's card. `rec` its live record, or undefined once the
// panel no longer holds it (a reloaded chat, a dismissed worker).
function subagentCardHtml(id, rec, now) {
  if (!rec) {
    return '<div class="subagent-head"><span class="subagent-name">Worker ' + esc(id) + '</span></div>' +
      '<div class="subagent-meta"><span class="overview-muted">Not running in this window; its report is in the chat when it finishes.</span></div>';
  }
  var o = jobOutcome(rec.status);
  var terminal = isTerminalStatus(rec.status);
  var stats = jobTaskStats(rec);
  var safeId = esc(rec.id || id);
  return '<div class="subagent-head"><span class="subagent-dot ' + o.cls + '"></span>' +
      '<span class="subagent-name">' + esc(rec.name || id) + '</span>' +
      '<span class="job-row-status ' + o.cls + '">' + esc(o.label) + '</span>' +
      '<span class="subagent-time">' + esc(jobElapsedLabel(rec.startedAt, rec.endedAt, now)) + '</span></div>' +
    (rec.currentTask || rec.task ? '<div class="subagent-task" title="' + esc(rec.currentTask || rec.task) + '">' + esc(rec.currentTask || rec.task) + '</div>' : '') +
    '<div class="subagent-meta">' +
      [stats.tokens, stats.uses, stats.activity].filter(Boolean).map(function (s) { return '<span>' + esc(s) + '</span>'; }).join('') +
      '<span class="subagent-actions"><button type="button" class="tool-io-btn" data-subagent-open="' + safeId + '">Open</button>' +
      (terminal ? '' : '<button type="button" class="tool-io-btn" data-agent-action="cancel" data-agent-id="' + safeId + '">Stop</button>') + '</span>' +
    '</div>';
}

function _subagentRecords() {
  return typeof agentFeedsData !== 'undefined' && agentFeedsData ? agentFeedsData : {};
}

function _paintSubagentCard(card) {
  var id = card.getAttribute('data-subagent-id');
  var html = subagentCardHtml(id, _subagentRecords()[id], Date.now());
  if (card._html !== html) { card._html = html; card.innerHTML = html; }
}

// The reply's worker cards, after its activity. Returns the container, or null.
function renderSubagentCards(bodyEl, toolEvents) {
  var ids = subagentIdsOf(toolEvents);
  if (!bodyEl || !ids.length) return null;
  var box = document.createElement('div');
  box.className = 'subagent-cards';
  ids.forEach(function (id) {
    var card = document.createElement('div');
    card.className = 'subagent-card';
    card.setAttribute('data-subagent-id', id);
    _paintSubagentCard(card);
    box.appendChild(card);
  });
  bodyEl.appendChild(box);
  return box;
}

if (typeof document !== 'undefined') {
  document.addEventListener('click', function (e) {
    var open = e.target && e.target.closest ? e.target.closest('[data-subagent-open]') : null;
    if (open && typeof openClaimJob === 'function') openClaimJob(open.getAttribute('data-subagent-open'));
  });
  setInterval(function () {
    document.querySelectorAll('.subagent-card[data-subagent-id]').forEach(_paintSubagentCard);
  }, 1000);
}
