// ── A personal agent's settings: one form, in a card or on the Agents hub ──
//
// Who the agent is, its jobs, tools, connectors, helper scripts, browser,
// trusted sites, permissions, notes, activity, model, and removing it. The
// menu button in the agent's chat opens it as a card (openCard); the Agents
// hub's agent page draws it in place (paint with a host), showing one tab's
// sections at a time: each section is a group tagged with the tab it belongs
// to (`data-tab`: jobs, settings, activity), and Save sends the whole form.
//
// External deps: laxPersonalAgents.ui and refresh (personal-agents.js);
// apiFetch (shared-api.js); laxAskTexts (ask-texts.js); laxAgentJobs, laxAgentTriggers, laxAgentTools,
// laxAgentConnectorTools, laxAgentHelpers, laxAgentBrowser, laxAgentTrusted,
// laxAgentPermissions, laxAgentNotes, laxAgentActivity (personal-agent-*.js);
// toggleModelMenu (chat-composer-menus.js).

var laxAgentSettings = (function () {
  function ui() { return window.laxPersonalAgents.ui; }

  /** One switch per connector connected to LAX, on where the agent has it. A
   *  switch the agent has for something no longer connected is listed too, so
   *  it can be turned off. */
  function paintConnectors(list, agent, connected, leave) {
    var el = ui().el;
    list.textContent = '';
    list.dataset.loaded = '1';
    var on = agent.connectors || [];
    var undrawn = {};
    var rows = connected.slice();
    on.forEach(function (id) {
      if (!connected.some(function (c) { return c.id === id; })) rows.push({ id: id, name: id, description: 'No longer connected to LAX', gone: true });
    });
    if (rows.length === 0) list.appendChild(el('div', 'collab-card-note', 'Nothing is connected to LAX yet. A key in your vault is not a connection on its own: set up its service under Integrations, then switch it on here.'));
    // Where a service is connected: a key in the vault becomes a connector there.
    var more = el('button', 'own-copy-btn quiet', rows.length === 0 ? 'Open Integrations' : 'Connect another service');
    more.type = 'button';
    more.addEventListener('click', function () { leave(); if (typeof window.openSettings === 'function') window.openSettings('integrations'); });
    if (rows.length === 0) { list.appendChild(more); return; }
    rows.forEach(function (c) {
      var row = el('label', 'agent-connector-row');
      var box = el('input');
      box.type = 'checkbox';
      box.value = c.id;
      box.checked = on.indexOf(c.id) !== -1;
      row.appendChild(box);
      row.appendChild(el('span', 'agent-connector-name', (c.icon ? c.icon + ' ' : '') + c.name));
      row.appendChild(el('span', 'agent-card-label', c.description || ''));
      list.appendChild(row);
      // Which of its actions this agent may take (personal-agent-connector-tools.js).
      var actions = !c.gone && window.laxAgentConnectorTools ? window.laxAgentConnectorTools.row(c, agent) : null;
      if (actions) list.appendChild(actions);
      // No switches to read back: Save sends the limit the agent has on it. For
      // a connected one, only tools it carries now, all the server accepts.
      var limit = actions ? undefined : (agent.connectorTools || {})[c.id];
      if (limit) undrawn[c.id] = c.gone ? limit : limit.filter(function (t) { return (c.tools || []).indexOf(t) !== -1; });
    });
    list.dataset.undrawnLimits = JSON.stringify(undrawn);
    list.appendChild(more);
  }

  /** The connectors could not be read: the section is not loaded, so Save
   *  leaves the agent's connectors and their limits as they are. */
  function connectorsUnread(list) {
    delete list.dataset.loaded;
    list.textContent = 'Could not load the connectors. Saving leaves them as they are.';
  }

  function readConnectors(list) {
    return Array.prototype.filter.call(list.querySelectorAll('.agent-connector-row > input[type=checkbox]'), function (box) { return box.checked; })
      .map(function (box) { return box.value; });
  }

  /** A node with the server's words about what this agent asks (ask-texts.js). */
  function asking(pick, tag, cls) {
    return window.laxAskTexts.put(ui().el(tag || 'div', cls || 'collab-card-note'), function (texts) { return pick(texts.agent); });
  }

  /** A section: its heading (and note) in a group tagged with its tab. */
  function section(box, tab, title, note) {
    var el = ui().el;
    var group = el('div', 'agent-card-group');
    group.dataset.tab = tab;
    group.appendChild(el('div', 'agent-card-section', title));
    if (note) group.appendChild(typeof note === 'string' ? el('div', 'collab-card-note', note) : note);
    box.appendChild(group);
    return group;
  }

  /** A section's body: a div with its class, filled by its module when loaded. */
  function body(group, cls) {
    var node = ui().el('div', cls);
    group.appendChild(node);
    return node;
  }

  /** Every section, in the card's order; returns the parts Save reads. */
  function sections(box, agent, leave) {
    var u = ui();
    var p = {};
    var identity = section(box, 'settings', 'Identity');
    p.name = u.field(identity, 'Name', u.input(agent.name, '', 60));
    p.icon = u.field(identity, 'Icon', u.input(agent.icon || '', 'An emoji', 8));
    // Its face: a picture drawn wherever it shows, saved at once (agent-face.js).
    if (window.laxAgentFace) u.field(identity, 'Picture', window.laxAgentFace.picker(agent));
    // The voice it speaks in on a call, and in a room's call (personal-agent-voice.js).
    if (window.laxAgentVoice) p.voice = u.field(identity, 'Voice on calls', window.laxAgentVoice.picker(agent));
    p.instructions = u.field(identity, 'Instructions', u.area(agent.instructions, 'How it should work for you', 4, 32000));

    var jobsGroup = section(box, 'jobs', 'Jobs', asking(function (t) { return t.job.section; }));
    p.jobs = body(jobsGroup, 'agent-jobs');
    (agent.jobs || []).forEach(function (job) { p.jobs.appendChild(window.laxAgentJobs.row(job, agent)); });
    if (window.laxAgentTriggers) window.laxAgentTriggers.paintStatus(p.jobs, agent);
    var add = u.el('button', 'own-copy-btn quiet', '+ Add a job');
    add.type = 'button';
    add.addEventListener('click', function () { p.jobs.appendChild(window.laxAgentJobs.row({ name: '', purpose: '' }, agent)); });
    jobsGroup.appendChild(add);

    // What it can do, by capability; each opens to its tools (personal-agent-tools.js).
    p.tools = body(section(box, 'settings', 'Tools', 'What it can do on its own. Its connectors, browser and helper scripts below add their own. You can also ask your main chat to change these; it shows you the change to approve.'), 'agent-tools');
    if (window.laxAgentTools) window.laxAgentTools.paint(p.tools, agent);

    p.connectors = body(section(box, 'settings', 'Connectors', 'What this agent may use, out of what is connected to LAX. Off takes away only this agent’s access: the connection itself stays, for LAX and for your other agents.'), 'agent-connectors');
    p.connectors.appendChild(u.el('div', 'collab-card-note', 'Loading…'));
    apiFetch('/api/personal-agents/connectors').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      if (!data || !Array.isArray(data.connectors)) { connectorsUnread(p.connectors); return; }
      paintConnectors(p.connectors, agent, data.connectors, leave);
      window.laxAgentJobs.paintConnectors(p.jobs, agent, data.connectors);
    }).catch(function () { connectorsUnread(p.connectors); });

    // Its helper scripts and the keys each gets (personal-agent-helpers.js).
    p.helpers = body(section(box, 'settings', 'Helper scripts'), 'agent-helpers');
    if (window.laxAgentHelpers) window.laxAgentHelpers.paint(p.helpers, agent);
    // Whose sign-ins its browser carries, and what it is signed in to (personal-agent-browser.js).
    p.browser = body(section(box, 'settings', 'Browser'), 'agent-browser');
    if (window.laxAgentBrowser) window.laxAgentBrowser.paint(p.browser, agent, p.connectors);
    // The sites it may learn from without asking (personal-agent-trusted.js).
    p.trusted = body(section(box, 'settings', 'Trusted sites'), 'agent-trusted');
    if (window.laxAgentTrusted) window.laxAgentTrusted.paint(p.trusted, agent);
    // What it may do without asking (personal-agent-permissions.js).
    p.permissions = body(section(box, 'settings', 'Permissions'), 'agent-permissions');
    // In command (agents/types.ts inCommand): above the per-kind boxes, which it covers.
    var command = u.el('label', 'agent-notes-free agent-in-command');
    p.inCommand = u.el('input');
    p.inCommand.type = 'checkbox';
    p.inCommand.checked = !!agent.inCommand;
    command.appendChild(p.inCommand);
    command.appendChild(asking(function (t) { return t.command.label; }, 'span', 'agent-card-label'));
    p.permissions.parentNode.insertBefore(command, p.permissions);
    p.permissions.parentNode.insertBefore(asking(function (t) { return t.command.note; }), p.permissions);
    if (window.laxAgentPermissions) window.laxAgentPermissions.paintAgent(p.permissions, agent);
    // What it has learned about how the user wants things done (personal-agent-notes.js).
    var notes = body(section(box, 'settings', 'Notes'), 'agent-notes');
    if (window.laxAgentNotes) window.laxAgentNotes.paint(notes, agent);
    // On by default: it keeps its own notes as it learns, and asks only after
    // reading a planted-looking instruction (agents/types.ts notesAskFirst).
    var notesFree = u.el('label', 'agent-notes-free');
    p.notesFree = u.el('input');
    p.notesFree.type = 'checkbox';
    p.notesFree.checked = !agent.notesAskFirst;
    notesFree.appendChild(p.notesFree);
    notesFree.appendChild(asking(function (t) { return t.notes.label; }, 'span', 'agent-card-label'));
    notes.appendChild(notesFree);
    notes.appendChild(asking(function (t) { return t.notes.note; }));
    // What it did, and any run of it again step by step (personal-agent-activity.js).
    var activity = body(section(box, 'activity', 'Activity'), 'agent-activity');
    if (window.laxAgentActivity) window.laxAgentActivity.paintList(activity, agent);
    return p;
  }

  /** The model it runs on is the one picked in its chat: open the chat's model menu. */
  function modelSection(box, agent, leave) {
    var model = ui().el('button', 'own-copy-btn quiet', 'Choose the model for this agent');
    model.type = 'button';
    model.title = 'The model picked in this agent’s chat is the one it runs on.';
    model.addEventListener('click', function () {
      leave();
      if (window.laxPersonalAgents.openById(agent.id) && typeof toggleModelMenu === 'function') toggleModelMenu();
    });
    section(box, 'settings', 'Model').appendChild(model);
  }

  /** The change Save sends: every part of the form that has loaded. */
  function patchOf(p) {
    var patch = { name: p.name.value.trim(), icon: p.icon.value.trim(), instructions: p.instructions.value, jobs: window.laxAgentJobs.read(p.jobs) };
    // Not sent until the list has loaded: an unloaded list is not "all off".
    if (p.connectors.dataset.loaded) {
      patch.connectors = readConnectors(p.connectors);
      if (window.laxAgentConnectorTools) {
        // No entry means every tool, so a limit with no switches drawn is sent too.
        var narrowedTools = Object.assign(JSON.parse(p.connectors.dataset.undrawnLimits || '{}'), window.laxAgentConnectorTools.read(p.connectors));
        // Only connectors still switched on keep a narrowing.
        patch.connectorTools = {};
        Object.keys(narrowedTools).forEach(function (id) { if (patch.connectors.indexOf(id) !== -1) patch.connectorTools[id] = narrowedTools[id]; });
      }
    }
    if (p.permissions.dataset.loaded) patch.freed = window.laxAgentPermissions.readAgent(p.permissions);
    if (p.tools.dataset.loaded) patch.tools = window.laxAgentTools.read(p.tools);
    var trustedList = window.laxAgentTrusted ? window.laxAgentTrusted.read(p.trusted) : undefined;
    if (trustedList) patch.trustedSites = trustedList;
    if (p.notesFree) patch.notesAskFirst = !p.notesFree.checked;
    if (p.inCommand) patch.inCommand = p.inCommand.checked;
    var voice = window.laxAgentVoice ? window.laxAgentVoice.read(p.voice) : undefined;
    if (voice !== undefined) patch.voice = voice;
    var helperList = window.laxAgentHelpers ? window.laxAgentHelpers.read(p.helpers) : undefined;
    if (helperList) patch.helpers = helperList;
    if (p.browser.dataset.loaded) { var b = window.laxAgentBrowser.read(p.browser); patch.browser = b.browser; if (b.blockedSites) patch.blockedSites = b.blockedSites; }
    return patch;
  }

  /**
   * Draw the agent's settings into `box`. `opts.leave` is called when the user
   * goes elsewhere (Cancel, Integrations, the model menu); `opts.saved` after a
   * save, `opts.deleted` after the agent is deleted; each defaults to leave.
   */
  function paint(box, agent, opts) {
    var u = ui();
    var leave = opts.leave;
    var p = sections(box, agent, leave);
    modelSection(box, agent, leave);
    var remove = u.el('button', 'own-copy-btn quiet agent-card-danger', 'Delete ' + agent.name);
    remove.type = 'button';
    section(box, 'settings', 'Remove').appendChild(remove);

    var saveRow = u.el('div', 'agent-card-group');
    saveRow.dataset.tab = 'jobs settings';
    box.appendChild(saveRow);
    var actions = u.actions(saveRow, 'Save', leave);
    remove.addEventListener('click', function () {
      if (!window.confirm('Delete ' + agent.name + '? Its chat stays, as an ordinary chat.')) return;
      u.send('DELETE', '/api/personal-agents/' + encodeURIComponent(agent.id), undefined, actions).then(function (data) {
        if (!data) return;
        window.laxPersonalAgents.refresh().then(opts.deleted || leave);
      });
    });
    actions.primary.addEventListener('click', function () {
      var missing = window.laxAgentJobs.missingPurpose(p.jobs);
      if (missing) { actions.error.textContent = missing.message; missing.field.focus(); return; }
      u.send('PATCH', '/api/personal-agents/' + encodeURIComponent(agent.id), patchOf(p), actions).then(function (data) {
        if (!data) return;
        window.laxPersonalAgents.refresh().then(opts.saved || leave);
      });
    });
  }

  /** The menu in an agent's chat: the whole form in a card. */
  function openCard(agent) {
    if (!agent || typeof apiFetch !== 'function') return;
    var u = ui();
    var box = u.card(agent.name + '’s settings');
    paint(box, agent, { leave: u.closeCard });
  }

  return { paint: paint, openCard: openCard };
})();
