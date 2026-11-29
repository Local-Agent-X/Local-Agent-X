// ── Personal agents: the sidebar's Agents section and an agent's settings ──
//
// A personal agent (src/agents/personal.ts) is a standing teammate with one
// chat of its own. The sidebar lists them under Pinned; the + makes one; a
// click opens its chat. In that chat the toolbar shows a menu button that
// opens the agent's settings: who it is, its jobs, its model, removing it.
//
// The server is the record (GET/POST/PATCH/DELETE /api/personal-agents). The
// list is re-read on a `settings_changed {personalAgents}` frame, so another
// tab's change shows here. An agent's chat is left out of Conversations
// (app-sidebar-render.js asks isAgentChat).
//
// External deps: apiFetch (shared-api.js); chats, saveChats, renderSidebar,
// selectChat (app-state.js, app-sidebar-render.js, app-sidebar-actions.js);
// setSidebarMode, sidebarMode (sidebar-mode.js); toggleModelMenu
// (chat-composer-menus.js).

var laxPersonalAgents = (function () {
  var agents = [];
  var paintedFor = null;

  function active() { try { return window.activeChat || null; } catch (e) { return null; } }
  function chatList() { return typeof chats !== 'undefined' && Array.isArray(chats) ? chats : []; }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** The agent whose standing chat this is, or null. */
  function ofChat(chatId) {
    for (var i = 0; i < agents.length; i++) if (agents[i].chatId && agents[i].chatId === chatId) return agents[i];
    return null;
  }

  function isAgentChat(chatId) { return !!ofChat(chatId); }

  /** An agent's chat the server made is not in this page's list until it is added. */
  function adopt(agent) {
    if (!agent.chatId || chatList().some(function (c) { return c.id === agent.chatId; })) return false;
    var now = Date.now();
    chatList().unshift({ id: agent.chatId, title: agent.name, messages: [], createdAt: now, updatedAt: now, _needsHydrate: true });
    return true;
  }

  function refresh() {
    if (typeof apiFetch !== 'function') return Promise.resolve();
    return apiFetch('/api/personal-agents').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      if (!data || !Array.isArray(data.agents)) return;
      agents = data.agents;
      var added = agents.map(adopt).some(Boolean);
      try { if (added && typeof saveChats === 'function') saveChats(); } catch (e) { /* the next sync lists them */ }
      // Conversations leaves an agent's chat out, so it is drawn again too.
      try { if (typeof renderSidebar === 'function') renderSidebar(); else renderSection(); } catch (e) { renderSection(); }
      paint();
    }).catch(function () { /* the next frame asks again */ });
  }

  // ── The sidebar section ──

  function renderSection() {
    var list = document.getElementById('agents-list');
    if (!list) return;
    list.textContent = '';
    var a = active();
    if (agents.length === 0) {
      list.appendChild(el('div', 'agents-empty', 'No agents yet. + makes one.'));
      return;
    }
    agents.forEach(function (agent) {
      var on = !!a && a.id === agent.chatId;
      var row = el('div', 'chat-item agent-item' + (on ? ' active' : ''));
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.setAttribute('aria-current', on ? 'true' : 'false');
      row.title = agent.description || agent.name;
      row.appendChild(el('span', 'agent-icon', agent.icon || '\u{1F464}'));
      row.appendChild(el('span', 'chat-title', agent.name));
      row.addEventListener('click', function () { openAgent(agent); });
      row.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openAgent(agent); } });
      list.appendChild(row);
    });
  }

  function openAgent(agent) {
    if (!agent.chatId) return;
    if (adopt(agent)) { try { saveChats(); } catch (e) {} }
    if (typeof sidebarMode !== 'undefined' && sidebarMode === 'code' && typeof setSidebarMode === 'function') setSidebarMode('chat');
    if (typeof selectChat === 'function') selectChat(agent.chatId);
    renderSection();
    paint();
  }

  // ── The menu button in the agent's chat ──

  function paint() {
    var a = active();
    paintedFor = a ? a.id : '';
    var btn = document.getElementById('agent-menu-btn');
    if (!btn) return;
    var agent = a ? ofChat(a.id) : null;
    btn.style.display = agent ? '' : 'none';
    btn.title = agent ? agent.name + '’s settings' : '';
    // How many of this agent's inbox items are waiting for the user (inbox-agents.js).
    if (typeof paintAgentInboxPill === 'function') paintAgentInboxPill();
  }

  /** Open an agent's chat by the agent's id; false when there is no such agent. */
  function openById(agentId) {
    var agent = agents.filter(function (a) { return a.id === agentId; })[0];
    if (!agent || !agent.chatId) return false;
    openAgent(agent);
    return true;
  }

  // ── Cards ──

  function closeCard() {
    var open = document.getElementById('agent-card');
    if (open) open.remove();
  }

  function card(title) {
    closeCard();
    var shell = el('div', 'collab-card');
    shell.id = 'agent-card';
    var box = el('div', 'collab-card-box');
    box.appendChild(el('div', 'collab-card-title', title));
    shell.appendChild(box);
    shell.addEventListener('click', function (e) { if (e.target === shell) closeCard(); });
    document.body.appendChild(shell);
    return box;
  }

  function field(box, label, control) {
    var wrap = el('label', 'agent-card-field');
    wrap.appendChild(el('span', 'agent-card-label', label));
    wrap.appendChild(control);
    box.appendChild(wrap);
    return control;
  }

  function input(value, placeholder, max) {
    var node = el('input', 'agent-card-input');
    node.type = 'text'; node.value = value || ''; node.placeholder = placeholder || ''; node.maxLength = max;
    return node;
  }

  function area(value, placeholder, rows, max) {
    var node = el('textarea', 'agent-card-input');
    node.value = value || ''; node.placeholder = placeholder || ''; node.rows = rows; node.maxLength = max;
    return node;
  }

  function actions(box, primaryLabel) {
    var error = el('div', 'collab-card-error');
    var row = el('div', 'collab-card-actions');
    var cancel = el('button', 'own-copy-btn quiet', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', closeCard);
    var primary = el('button', 'own-copy-btn', primaryLabel);
    primary.type = 'button';
    row.appendChild(cancel); row.appendChild(primary);
    box.appendChild(error); box.appendChild(row);
    return { error: error, primary: primary };
  }

  /** Send a write; resolves to the server's answer, or sets the card's error and resolves to null. */
  function send(method, path, body, ui) {
    ui.primary.disabled = true;
    ui.error.textContent = '';
    var opts = { method: method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    return apiFetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data }; });
    }).then(function (out) {
      if (out.ok) return out.data;
      ui.error.textContent = out.data.error || 'That did not work.';
      ui.primary.disabled = false;
      return null;
    }).catch(function () {
      ui.error.textContent = 'Could not reach the server.';
      ui.primary.disabled = false;
      return null;
    });
  }

  /** The + in the sidebar: a name and what the agent's job is. */
  function create() {
    if (typeof apiFetch !== 'function') return;
    var box = card('New agent');
    box.appendChild(el('div', 'collab-card-note', 'A standing teammate with its own chat. It starts with no connectors and no browser: it can read your memory and the web. You give it access in its settings.'));
    var name = field(box, 'Name', input('', 'Steve', 60));
    var job = field(box, 'What is its job?', area('', 'Manage my email and my travel.', 3, 2000));
    var ui = actions(box, 'Create');
    function update() { ui.primary.disabled = !name.value.trim() || !job.value.trim(); }
    name.addEventListener('input', update);
    job.addEventListener('input', update);
    update();
    ui.primary.addEventListener('click', function () {
      send('POST', '/api/personal-agents', { name: name.value.trim(), job: job.value.trim() }, ui).then(function (data) {
        if (!data || !data.agent) return;
        closeCard();
        refresh().then(function () { openAgent(data.agent); });
      });
    });
    name.focus();
  }

  /** One job: what it is, when it runs on its own, and what it may use then. */
  function jobRow(job, agent) {
    var row = el('div', 'agent-job');
    row.dataset.jobId = job.id || '';
    var what = el('div', 'agent-job-row');
    var name = input(job.name, 'Email', 60);
    name.className += ' agent-job-name';
    what.appendChild(name);
    var purpose = area(job.purpose, 'What this job covers', 2, 2000);
    purpose.className += ' agent-job-purpose';
    what.appendChild(purpose);
    var remove = el('button', 'own-copy-btn quiet', '×');
    remove.type = 'button';
    remove.title = 'Remove this job';
    remove.setAttribute('aria-label', 'Remove this job');
    remove.addEventListener('click', function () { row.remove(); });
    what.appendChild(remove);
    row.appendChild(what);

    var when = el('div', 'agent-job-when');
    var schedule = input(job.schedule || '', 'Runs on its own: 0 8 * * * or 30m. Blank: only when asked', 120);
    schedule.className += ' agent-job-schedule';
    schedule.setAttribute('aria-label', 'Schedule');
    when.appendChild(schedule);
    var paused = el('label', 'agent-job-paused');
    var pausedBox = el('input');
    pausedBox.type = 'checkbox';
    pausedBox.className = 'agent-job-paused-box';
    pausedBox.checked = !!job.paused;
    paused.appendChild(pausedBox);
    paused.appendChild(el('span', 'agent-card-label', 'Paused'));
    when.appendChild(paused);
    if (job.id && agent) {
      var run = el('button', 'own-copy-btn quiet', 'Run now');
      run.type = 'button';
      run.title = 'Run this job in the background now. Its report lands in this chat; anything that sends or changes something waits for your approval.';
      run.addEventListener('click', function () {
        run.disabled = true;
        apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/jobs/' + encodeURIComponent(job.id) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .then(function (res) { run.textContent = res && res.ok ? 'Started' : 'Could not start'; })
          .catch(function () { run.textContent = 'Could not start'; });
      });
      when.appendChild(run);
    }
    row.appendChild(when);
    // Which of the agent's connectors a run of this job holds; filled once they have loaded.
    var uses = el('div', 'agent-job-uses');
    uses.dataset.connectors = job.connectors ? JSON.stringify(job.connectors) : '';
    row.appendChild(uses);
    return row;
  }

  /** Under each job, the agent's connectors it uses when it runs on its own.
   *  All ticked means "whatever the agent has", so a connector switched on
   *  later is included; unticking one narrows the job to the rest. */
  function paintJobConnectors(jobs, agent, connected) {
    var mine = connected.filter(function (c) { return (agent.connectors || []).indexOf(c.id) !== -1; });
    Array.prototype.forEach.call(jobs.querySelectorAll('.agent-job-uses'), function (uses) {
      uses.textContent = '';
      uses.dataset.loaded = '1';
      if (mine.length === 0) return;
      var own = uses.dataset.connectors ? JSON.parse(uses.dataset.connectors) : null;
      uses.appendChild(el('span', 'agent-card-label', 'On its own it may use:'));
      mine.forEach(function (c) {
        var label = el('label', 'agent-job-use');
        var box = el('input');
        box.type = 'checkbox';
        box.value = c.id;
        box.checked = !own || own.indexOf(c.id) !== -1;
        label.appendChild(box);
        label.appendChild(el('span', 'agent-card-label', c.name));
        uses.appendChild(label);
      });
    });
  }

  function readJobs(list) {
    return Array.prototype.map.call(list.querySelectorAll('.agent-job'), function (row) {
      var job = { name: row.querySelector('.agent-job-name').value.trim(), purpose: row.querySelector('.agent-job-purpose').value.trim() };
      if (row.dataset.jobId) job.id = row.dataset.jobId;
      var schedule = row.querySelector('.agent-job-schedule').value.trim();
      if (schedule) { job.schedule = schedule; if (row.querySelector('.agent-job-paused-box').checked) job.paused = true; }
      var uses = row.querySelector('.agent-job-uses');
      if (uses.dataset.loaded) {
        var boxes = Array.prototype.slice.call(uses.querySelectorAll('input[type=checkbox]'));
        var ticked = boxes.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
        // All ticked is "whatever the agent has": nothing is sent, so nothing is pinned.
        if (boxes.length > 0 && ticked.length < boxes.length) job.connectors = ticked;
      } else if (uses.dataset.connectors) {
        job.connectors = JSON.parse(uses.dataset.connectors);
      }
      return job;
    }).filter(function (job) { return job.purpose; });
  }

  /** One switch per connector connected to LAX, on where the agent has it. A
   *  switch the agent has for something no longer connected is listed too, so
   *  it can be turned off. */
  function paintConnectors(list, agent, connected) {
    list.textContent = '';
    list.dataset.loaded = '1';
    var on = agent.connectors || [];
    var rows = connected.slice();
    on.forEach(function (id) {
      if (!connected.some(function (c) { return c.id === id; })) rows.push({ id: id, name: id, description: 'No longer connected to LAX', gone: true });
    });
    if (rows.length === 0) {
      list.appendChild(el('div', 'collab-card-note', 'Nothing is connected to LAX yet. Connect a service in Settings, then switch it on here.'));
      return;
    }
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
    });
  }

  function readConnectors(list) {
    return Array.prototype.filter.call(list.querySelectorAll('input[type=checkbox]'), function (box) { return box.checked; })
      .map(function (box) { return box.value; });
  }

  /** The menu in an agent's chat: who it is, its jobs, its connectors, its model, removing it. */
  function openSettings() {
    var a = active();
    var agent = a ? ofChat(a.id) : null;
    if (!agent || typeof apiFetch !== 'function') return;
    var box = card(agent.name + '’s settings');

    box.appendChild(el('div', 'agent-card-section', 'Identity'));
    var name = field(box, 'Name', input(agent.name, '', 60));
    var icon = field(box, 'Icon', input(agent.icon || '', 'An emoji', 8));
    var instructions = field(box, 'Instructions', area(agent.instructions, 'How it should work for you', 4, 8000));

    box.appendChild(el('div', 'agent-card-section', 'Jobs'));
    box.appendChild(el('div', 'collab-card-note', 'What it is for. Other agents read these to decide who can help. A job with a schedule runs on its own: it reads and prepares, and anything that sends or changes something waits for your approval.'));
    var jobs = el('div', 'agent-jobs');
    (agent.jobs || []).forEach(function (job) { jobs.appendChild(jobRow(job, agent)); });
    box.appendChild(jobs);
    var add = el('button', 'own-copy-btn quiet', '+ Add a job');
    add.type = 'button';
    add.addEventListener('click', function () { jobs.appendChild(jobRow({ name: '', purpose: '' }, agent)); });
    box.appendChild(add);

    box.appendChild(el('div', 'agent-card-section', 'Connectors'));
    box.appendChild(el('div', 'collab-card-note', 'What this agent may use, out of what is connected to LAX. Off takes away only this agent’s access: the connection itself stays, for LAX and for your other agents.'));
    var connectors = el('div', 'agent-connectors');
    connectors.appendChild(el('div', 'collab-card-note', 'Loading…'));
    box.appendChild(connectors);
    apiFetch('/api/personal-agents/connectors').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      var connected = data && Array.isArray(data.connectors) ? data.connectors : [];
      paintConnectors(connectors, agent, connected);
      paintJobConnectors(jobs, agent, connected);
    }).catch(function () { paintConnectors(connectors, agent, []); });

    // What it did, and any run of it again step by step (personal-agent-activity.js).
    box.appendChild(el('div', 'agent-card-section', 'Activity'));
    var activity = el('div', 'agent-activity');
    box.appendChild(activity);
    if (window.laxAgentActivity) window.laxAgentActivity.paintList(activity, agent);

    box.appendChild(el('div', 'agent-card-section', 'Model'));
    var model = el('button', 'own-copy-btn quiet', 'Choose the model for this agent');
    model.type = 'button';
    model.title = 'The model picked in this chat is the one this agent runs on.';
    model.addEventListener('click', function () { closeCard(); if (typeof toggleModelMenu === 'function') toggleModelMenu(); });
    box.appendChild(model);

    box.appendChild(el('div', 'agent-card-section', 'Remove'));
    var remove = el('button', 'own-copy-btn quiet agent-card-danger', 'Delete ' + agent.name);
    remove.type = 'button';
    box.appendChild(remove);

    var ui = actions(box, 'Save');
    remove.addEventListener('click', function () {
      if (!window.confirm('Delete ' + agent.name + '? Its chat stays, as an ordinary chat.')) return;
      send('DELETE', '/api/personal-agents/' + encodeURIComponent(agent.id), undefined, ui).then(function (data) {
        if (!data) return;
        closeCard();
        refresh();
      });
    });
    ui.primary.addEventListener('click', function () {
      var patch = { name: name.value.trim(), icon: icon.value.trim(), instructions: instructions.value, jobs: readJobs(jobs) };
      // Not sent until the list has loaded: an unloaded list is not "all off".
      if (connectors.dataset.loaded) patch.connectors = readConnectors(connectors);
      send('PATCH', '/api/personal-agents/' + encodeURIComponent(agent.id), patch, ui).then(function (data) {
        if (!data) return;
        closeCard();
        refresh();
      });
    });
  }

  function init() {
    refresh();
    // Another chat was opened: the section's highlight and the menu button follow it.
    setInterval(function () { var a = active(); if ((a ? a.id : '') !== paintedFor) { renderSection(); paint(); } }, 1000);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }

  return { refresh: refresh, renderSection: renderSection, isAgentChat: isAgentChat, ofChat: ofChat, openById: openById, create: create, openSettings: openSettings };
})();
