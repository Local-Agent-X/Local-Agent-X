// ── What a personal agent may do without asking ──
//
// In an agent's settings (personal-agents.js), Permissions holds what the user
// set it free to do. Every agent starts with nothing here: it drafts, and each
// draft waits in the inbox for a yes. Four kinds of action can be freed for
// the whole agent, or for one job's own runs. Deleting, a first message to
// someone new, and sending private content somewhere the user did not name are
// each a switch of their own: freeing "send messages" turns none of them on.
// What still asks whatever is ticked is the server's to say (ask-texts.js).
//
// The section also shows the user's answers to the agent's drafts so far
// (GET /api/personal-agents/<id>/approvals, src/agents/approval-record.ts),
// which is what the app's own suggestions to loosen are based on.
//
// External deps: apiFetch (shared-api.js); laxAskTexts (ask-texts.js).

var laxAgentPermissions = (function () {
  // The kinds of action that can be freed (FREEABLE_ACTIONS, src/agents/types.ts).
  var ACTIONS = ['external-comms', 'network-write', 'workspace-write', 'shell', 'publish'];
  // Each its own yes; never implied by the kinds above, never suggested by the app.
  var SWITCHES = ['delete', 'firstContact', 'privateToPublic'];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** A line of the server's own words about the permissions. */
  function note(pick) {
    return window.laxAskTexts.put(el('div', 'collab-card-note'), function (texts) { return pick(texts.agent); });
  }

  /** `label` picks the box's words from what the server says of an agent. */
  function tick(cls, value, label, checked) {
    var row = el('label', cls);
    var box = el('input');
    box.type = 'checkbox';
    box.value = value;
    box.checked = !!checked;
    row.appendChild(box);
    row.appendChild(window.laxAskTexts.put(el('span', 'agent-card-label'), function (texts) { return label(texts.agent); }));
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
    container.appendChild(note(function (t) { return t.permissions.intro; }));
    var actions = el('div', 'agent-free-list');
    ACTIONS.forEach(function (id) { actions.appendChild(tick('agent-free-action', id, function (t) { return t.permissions.actions[id]; }, (freed.actions || []).indexOf(id) !== -1)); });
    container.appendChild(actions);
    container.appendChild(note(function (t) { return t.permissions.switchesNote; }));
    var switches = el('div', 'agent-free-list');
    SWITCHES.forEach(function (id) { switches.appendChild(tick('agent-free-switch', id, function (t) { return t.permissions.switches[id]; }, freed[id] === true)); });
    container.appendChild(switches);
    container.appendChild(note(function (t) { return t.permissions.still; }));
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
    own.appendChild(window.laxAskTexts.put(el('span', 'agent-card-label'), function (texts) { return texts.agent.job.label; }));
    ACTIONS.forEach(function (id) { own.appendChild(tick('agent-job-free-action', id, function (t) { return t.permissions.actions[id]; }, freed.indexOf(id) !== -1)); });
    own.appendChild(note(function (t) { return t.job.note; }));
    row.appendChild(own);
  }

  function readJob(row) {
    return { actions: ticked(row, 'agent-job-free-action') };
  }

  /** Your answers to its drafts so far, one line per job and kind of action. */
  function paintRecord(container, agent) {
    var read = apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/approvals')
      .then(function (res) { return res && res.ok ? res.json() : null; });
    Promise.all([read, window.laxAskTexts.load()])
      .then(function (both) {
        var data = both[0];
        var nouns = both[1] ? both[1].agent.permissions.nouns : {};
        var rows = data && Array.isArray(data.approvals) ? data.approvals : [];
        if (rows.length === 0) return;
        container.appendChild(el('div', 'agent-card-label', 'Your answers to its drafts so far'));
        rows.forEach(function (r) {
          var job = (agent.jobs || []).filter(function (j) { return j.id === r.jobId; })[0];
          var what = (job ? job.name : 'In its chat') + ' · ' + (nouns[r.action] || r.action);
          container.appendChild(el('div', 'collab-card-note', what + ': ' + r.approved + ' approved as written, ' + r.edited + ' approved after a change, ' + r.declined + ' declined'));
        });
      })
      .catch(function () { /* the record is a courtesy; the switches work without it */ });
  }

  return { paintAgent: paintAgent, readAgent: readAgent, paintJob: paintJob, readJob: readJob };
})();
