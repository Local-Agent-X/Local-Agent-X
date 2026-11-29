// ── A personal agent's activity, and one run of it step by step ──
//
// In an agent's settings (personal-agents.js), Activity lists what the agent
// did: each background run, and each turn of its chat that used a tool
// (GET /api/personal-agents/<id>/activity, src/agents/activity.ts). A click
// opens that entry again, step by step: what the agent said before each call,
// what it called with, what came back, and whether the call ran, was refused
// or is waiting for the user. A step that read text shaped like a planted
// instruction, and a step held because of one, are marked, and the view opens
// on the first of them. Watching a run again never runs anything.
//
// External deps: apiFetch (shared-api.js).

var laxAgentActivity = (function () {
  var STATUS_WORDS = { ok: 'ran', error: 'failed', blocked: 'held', declined: 'declined', timeout: 'timed out', cancelled: 'cancelled', pending: 'never returned', running: 'started' };
  var ENTRY_WORDS = { working: 'running', succeeded: 'finished', failed: 'failed', cancelled: 'cancelled', done: 'in its chat' };

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function when(ms) {
    if (!ms) return '';
    try { return new Date(ms).toLocaleString(); } catch (e) { return ''; }
  }

  function read(path) {
    return apiFetch(path).then(function (res) { return res && res.ok ? res.json() : null; }).catch(function () { return null; });
  }

  /** The agent's timeline, newest first, into `container`. */
  function paintList(container, agent) {
    container.textContent = '';
    container.appendChild(el('div', 'collab-card-note', 'Loading…'));
    read('/api/personal-agents/' + encodeURIComponent(agent.id) + '/activity').then(function (data) {
      container.textContent = '';
      var entries = data && Array.isArray(data.activity) ? data.activity : [];
      if (entries.length === 0) {
        container.appendChild(el('div', 'collab-card-note', 'Nothing yet. A run of one of its jobs, or a chat turn where it uses a tool, shows here.'));
        return;
      }
      entries.forEach(function (entry) {
        var row = el('button', 'agent-activity-row');
        row.type = 'button';
        row.appendChild(el('span', 'agent-activity-title', entry.title));
        var facts = [ENTRY_WORDS[entry.status] || entry.status, entry.actions + (entry.actions === 1 ? ' action' : ' actions')];
        if (entry.held > 0) facts.push(entry.held + ' held');
        row.appendChild(el('span', 'agent-card-label', when(entry.at) + ' · ' + facts.join(' · ')));
        row.addEventListener('click', function () { openReplay(agent, entry); });
        container.appendChild(row);
      });
    });
  }

  function closeReplay() {
    var open = document.getElementById('agent-activity-card');
    if (open) open.remove();
  }

  function block(parent, label, text, cls) {
    if (!text) return;
    parent.appendChild(el('div', 'agent-card-label', label));
    parent.appendChild(el('pre', 'agent-step-text' + (cls ? ' ' + cls : ''), text));
  }

  function stepNode(step) {
    var flagged = step.carriedInjection || step.heldAfterInjection;
    var node = el('div', 'agent-step' + (flagged ? ' flagged' : ''));
    node.id = 'agent-step-' + step.index;
    var head = el('div', 'agent-step-head');
    head.appendChild(el('span', 'agent-step-tool', (step.index + 1) + '. ' + step.tool));
    head.appendChild(el('span', 'agent-step-status ' + step.status, STATUS_WORDS[step.status] || step.status));
    node.appendChild(head);
    if (step.carriedInjection) node.appendChild(el('div', 'agent-step-flag', 'What came back here held text that looks like a planted instruction.'));
    if (step.heldAfterInjection) node.appendChild(el('div', 'agent-step-flag', 'Held: the run had read text that looks like a planted instruction before this.'));
    block(node, 'Why, in its own words (a claim, not a fact)', step.said);
    block(node, 'Called with', step.args);
    if (step.refusal) block(node, 'Why it did not run on its own', step.refusal.reason);
    if (step.waitingIn) node.appendChild(el('div', 'agent-card-label', 'Waiting for your approval in the inbox.'));
    block(node, 'Came back', step.result, 'result');
    return node;
  }

  /** One entry again, step by step, opened on the first marked step. */
  function openReplay(agent, entry) {
    closeReplay();
    var shell = el('div', 'collab-card');
    shell.id = 'agent-activity-card';
    var box = el('div', 'collab-card-box agent-replay');
    box.appendChild(el('div', 'collab-card-title', entry.title));
    box.appendChild(el('div', 'collab-card-note', when(entry.at) + ' · watching it again runs nothing'));
    var body = el('div', 'agent-steps');
    body.appendChild(el('div', 'collab-card-note', 'Loading…'));
    box.appendChild(body);
    var close = el('button', 'own-copy-btn quiet', 'Close');
    close.type = 'button';
    close.addEventListener('click', closeReplay);
    box.appendChild(close);
    shell.appendChild(box);
    shell.addEventListener('click', function (e) { if (e.target === shell) closeReplay(); });
    document.body.appendChild(shell);

    read('/api/personal-agents/' + encodeURIComponent(agent.id) + '/activity/' + encodeURIComponent(entry.id)).then(function (replay) {
      body.textContent = '';
      if (!replay || !Array.isArray(replay.steps)) {
        body.appendChild(el('div', 'collab-card-note', 'This entry has no record to show.'));
        return;
      }
      block(body, 'It was asked', replay.task);
      if (replay.steps.length === 0) body.appendChild(el('div', 'collab-card-note', 'It used no tool.'));
      replay.steps.forEach(function (step) { body.appendChild(stepNode(step)); });
      block(body, 'Its report', replay.report);
      var first = replay.firstFlagged >= 0 ? document.getElementById('agent-step-' + replay.firstFlagged) : null;
      if (first && typeof first.scrollIntoView === 'function') first.scrollIntoView({ block: 'start' });
    });
  }

  return { paintList: paintList, openReplay: openReplay };
})();
