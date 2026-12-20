// ── What a personal agent may do without asking ──
//
// In an agent's settings (personal-agents.js), Permissions holds what the user
// set it free to do. Every agent starts with nothing here: it drafts, and each
// draft waits in the inbox for a yes. Four kinds of action can be freed for
// the whole agent, or for one job's own runs. Deleting, a first message to
// someone new, and sending private content somewhere the user did not name are
// each a switch of their own: freeing "send messages" turns none of them on.
// One rule has no switch (src/tool-execution/injection-exposure.ts): a run
// that read something shaped like a planted instruction acts on nothing by
// itself, whatever is ticked here.
//
// The section also shows the user's answers to the agent's drafts so far
// (GET /api/personal-agents/<id>/approvals, src/agents/approval-record.ts),
// which is what the app's own suggestions to loosen are based on.
//
// External deps: apiFetch (shared-api.js).

var laxAgentPermissions = (function () {
  // The kinds of action that can be freed (FREEABLE_ACTIONS, src/agents/types.ts).
  var ACTIONS = [
    { id: 'external-comms', label: 'Send messages', noun: 'sending messages' },
    { id: 'network-write', label: 'Change things in connected services', noun: 'changes in connected services' },
    { id: 'workspace-write', label: 'Write files', noun: 'writing files' },
    { id: 'shell', label: 'Run commands on this computer (any file or site it can reach)', noun: 'running commands' },
    { id: 'publish', label: 'Publish', noun: 'publishing' },
  ];
  // Each its own yes; never implied by the kinds above, never suggested by the app.
  var SWITCHES = [
    { id: 'delete', label: 'Delete things' },
    { id: 'firstContact', label: 'Write to someone it has not written to before' },
    { id: 'privateToPublic', label: 'Send private content somewhere you did not name' },
  ];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function tick(cls, value, label, checked) {
    var row = el('label', cls);
    var box = el('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = !!checked;
    row.appendChild(box);
    row.appendChild(el('span', 'agent-card-label', label));
    return row;
  }

  function ticked(container, cls) {
    return Array.prototype.filter.call(container.querySelectorAll('.' + cls + ' input'), function (box) { return box.checked; })
      .map(function (box) { return box.value; });
  }

  /** The agent's own permissions, into `container`. */
  function paintAgent(container, agent) {
    var freed = agent.freed || {};
    container.textContent = '';
    container.appendChild(el('div', 'collab-card-note', 'Unticked, it drafts and waits for your yes in the inbox. Ticked, it does that kind of thing on its own, in its chat and in every job.'));
    var actions = el('div', 'agent-free-list');
    ACTIONS.forEach(function (a) { actions.appendChild(tick('agent-free-action', a.id, a.label, (freed.actions || []).indexOf(a.id) !== -1)); });
    container.appendChild(actions);
    container.appendChild(el('div', 'collab-card-note', 'Each of these is its own yes. None is included in the ones above.'));
    var switches = el('div', 'agent-free-list');
    SWITCHES.forEach(function (s) { switches.appendChild(tick('agent-free-switch', s.id, s.label, freed[s.id] === true)); });
    container.appendChild(switches);
    container.appendChild(el('div', 'collab-card-note', 'One rule has no switch: in a run that read something that looks like a planted instruction, it acts on nothing by itself.'));
    var record = el('div', 'agent-free-record');
    container.appendChild(record);
    paintRecord(record, agent);
    container.dataset.loaded = '1';
  }

  function readAgent(container) {
    var freed = { actions: ticked(container, 'agent-free-action') };
    ticked(container, 'agent-free-switch').forEach(function (id) { freed[id] = true; });
    return freed;
  }

  /** Under one job: what its own runs may also do without asking. */
  function paintJob(row, job) {
    var own = el('div', 'agent-job-free');
    var freed = (job.freed && job.freed.actions) || [];
    own.appendChild(el('span', 'agent-card-label', 'On its own it may, without asking:'));
    ACTIONS.forEach(function (a) { own.appendChild(tick('agent-job-free-action', a.id, a.label, freed.indexOf(a.id) !== -1)); });
    row.appendChild(own);
  }

  function readJob(row) {
    return { actions: ticked(row, 'agent-job-free-action') };
  }

  /** Your answers to its drafts so far, one line per job and kind of action. */
  function paintRecord(container, agent) {
    apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/approvals')
      .then(function (res) { return res && res.ok ? res.json() : null; })
      .then(function (data) {
        var rows = data && Array.isArray(data.approvals) ? data.approvals : [];
        if (rows.length === 0) return;
        container.appendChild(el('div', 'agent-card-label', 'Your answers to its drafts so far'));
        rows.forEach(function (r) {
          var job = (agent.jobs || []).filter(function (j) { return j.id === r.jobId; })[0];
          var action = ACTIONS.filter(function (a) { return a.id === r.action; })[0];
          var what = (job ? job.name : 'In its chat') + ' · ' + (action ? action.noun : r.action);
          container.appendChild(el('div', 'collab-card-note', what + ': ' + r.approved + ' approved as written, ' + r.edited + ' approved after a change, ' + r.declined + ' declined'));
        });
      })
      .catch(function () { /* the record is a courtesy; the switches work without it */ });
  }

  return { paintAgent: paintAgent, readAgent: readAgent, paintJob: paintJob, readJob: readJob };
})();
