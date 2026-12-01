// ── Personal agents: the sidebar's Agents section and an agent's settings ──
//
// A personal agent (src/agents/personal.ts) is a standing teammate with one
// chat of its own. The sidebar lists them under Pinned; the + makes one; a
// click opens its chat. In that chat the toolbar shows a menu button that
// opens the agent's settings: who it is, its jobs (personal-agent-jobs.js),
// its connectors, what it may do without asking, its model, removing it.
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
    paintTabBadge();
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
      // Working: a run of it is under way, or its chat is mid-reply.
      var busy = agent.working || (typeof isChatActive === 'function' && agent.chatId && isChatActive(agent.chatId));
      if (busy) { row.appendChild(el('span', 'chat-dot active-pulse')); row.title = agent.name + ' is working'; }
      // How many of its inbox items are waiting for the user (inbox-agents.js).
      var waiting = typeof agentWaitingCount === 'function' ? agentWaitingCount(agent.id) : 0;
      if (waiting > 0) {
        var count = row.appendChild(el('span', 'agent-waiting', waiting > 99 ? '99+' : String(waiting)));
        count.title = waiting === 1 ? '1 waiting for your answer' : waiting + ' waiting for your answer';
        count.setAttribute('aria-label', count.title);
      }
      row.addEventListener('click', function () { openAgent(agent); });
      row.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openAgent(agent); } });
      list.appendChild(row);
    });
  }

  /** The sidebar's Agents button: a pulse while one works, the drafts waiting (sidebar-mode.js). */
  function paintTabBadge() {
    if (typeof paintAgentsTabBadge !== 'function') return;
    var working = agents.some(function (agent) { return agent.working || (typeof isChatActive === 'function' && agent.chatId && isChatActive(agent.chatId)); });
    var waiting = typeof agentWaitingCount === 'function' ? agents.reduce(function (n, agent) { return n + agentWaitingCount(agent.id); }, 0) : 0;
    paintAgentsTabBadge(working, waiting);
  }

  function openAgent(agent) {
    if (!agent.chatId) return;
    if (adopt(agent)) { try { saveChats(); } catch (e) {} }
    if (typeof sidebarMode !== 'undefined' && sidebarMode !== 'agents' && typeof setSidebarMode === 'function') setSidebarMode('agents');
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

  /** The + in the sidebar: a name and a description of its job, then the
   *  tools a model suggests for that job (personal-agent-tools.js), ticked
   *  for the user to change before anything is made. */
  function create() {
    if (typeof apiFetch !== 'function') return;
    var box = card('New agent');
    box.appendChild(el('div', 'collab-card-note', 'A standing teammate with its own chat. It starts with no connectors, and a browser of its own that is signed in nowhere. Describe its job as fully as you can: the tools it gets are picked from that, and you can change them.'));
    var name = field(box, 'Name', input('', 'Steve', 60));
    var job = field(box, 'What does it do?', area('', 'Enter purchase orders and invoices into Thrive, add items that are not in the system yet, and check the totals match the invoice.', 5, 2000));
    var startFrom = window.laxAgentStart ? window.laxAgentStart.paint(box, { name: name, job: job }, isAgentChat) : function () { return {}; };
    var tools = el('div', 'agent-tools-pick');
    box.appendChild(tools);
    var ui = actions(box, 'Next: pick its tools');
    var picked = false;
    function update() { ui.primary.disabled = !name.value.trim() || !job.value.trim(); }
    name.addEventListener('input', update);
    // A changed description is a different job: its tools are picked again.
    job.addEventListener('input', function () { if (picked) { picked = false; tools.textContent = ''; ui.primary.textContent = 'Next: pick its tools'; } update(); });
    update();
    ui.primary.addEventListener('click', function () {
      // A saved agent brings its own tools' starting kit; nothing to pick.
      var from = startFrom();
      if (!picked && !from.fromAgent && window.laxAgentTools) {
        ui.primary.disabled = true;
        window.laxAgentTools.pick(tools, job.value.trim()).then(function () {
          picked = true;
          ui.primary.textContent = 'Create';
          update();
        });
        return;
      }
      var body = Object.assign({ name: name.value.trim(), job: job.value.trim() }, from);
      if (picked && !from.fromAgent) body.capabilities = window.laxAgentTools.readPicked(tools);
      send('POST', '/api/personal-agents', body, ui).then(function (data) {
        if (!data || !data.agent) return;
        closeCard();
        refresh().then(function () { openAgent(data.agent); });
      });
    });
    name.focus();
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
    if (rows.length === 0) list.appendChild(el('div', 'collab-card-note', 'Nothing is connected to LAX yet. A key in your vault is not a connection on its own: set up its service under Integrations, then switch it on here.'));
    // Where a service is connected: a key in the vault becomes a connector there.
    var more = el('button', 'own-copy-btn quiet', rows.length === 0 ? 'Open Integrations' : 'Connect another service');
    more.type = 'button';
    more.addEventListener('click', function () { closeCard(); if (typeof window.openSettings === 'function') window.openSettings('integrations'); });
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
    });
    list.appendChild(more);
  }

  function readConnectors(list) {
    return Array.prototype.filter.call(list.querySelectorAll('.agent-connector-row > input[type=checkbox]'), function (box) { return box.checked; })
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
    var instructions = field(box, 'Instructions', area(agent.instructions, 'How it should work for you', 4, 32000));

    box.appendChild(el('div', 'agent-card-section', 'Jobs'));
    box.appendChild(el('div', 'collab-card-note', 'What it is for. Other agents read these to decide who can help. A job with a schedule runs on its own: it reads and prepares, and anything that sends or changes something waits for your approval.'));
    var jobs = el('div', 'agent-jobs');
    (agent.jobs || []).forEach(function (job) { jobs.appendChild(window.laxAgentJobs.row(job, agent)); });
    if (window.laxAgentTriggers) window.laxAgentTriggers.paintStatus(jobs, agent);
    box.appendChild(jobs);
    var add = el('button', 'own-copy-btn quiet', '+ Add a job');
    add.type = 'button';
    add.addEventListener('click', function () { jobs.appendChild(window.laxAgentJobs.row({ name: '', purpose: '' }, agent)); });
    box.appendChild(add);

    // What it can do, by capability; each opens to its tools (personal-agent-tools.js).
    box.appendChild(el('div', 'agent-card-section', 'Tools'));
    box.appendChild(el('div', 'collab-card-note', 'What it can do on its own. Its connectors, browser and helper scripts below add their own. You can also ask your main chat to change these; it shows you the change to approve.'));
    var tools = el('div', 'agent-tools');
    box.appendChild(tools);
    if (window.laxAgentTools) window.laxAgentTools.paint(tools, agent);

    box.appendChild(el('div', 'agent-card-section', 'Connectors'));
    box.appendChild(el('div', 'collab-card-note', 'What this agent may use, out of what is connected to LAX. Off takes away only this agent’s access: the connection itself stays, for LAX and for your other agents.'));
    var connectors = el('div', 'agent-connectors');
    connectors.appendChild(el('div', 'collab-card-note', 'Loading…'));
    box.appendChild(connectors);
    apiFetch('/api/personal-agents/connectors').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      var connected = data && Array.isArray(data.connectors) ? data.connectors : [];
      paintConnectors(connectors, agent, connected);
      window.laxAgentJobs.paintConnectors(jobs, agent, connected);
    }).catch(function () { paintConnectors(connectors, agent, []); });

    // Its helper scripts and the keys each gets (personal-agent-helpers.js).
    box.appendChild(el('div', 'agent-card-section', 'Helper scripts'));
    var helpers = el('div', 'agent-helpers');
    box.appendChild(helpers);
    if (window.laxAgentHelpers) window.laxAgentHelpers.paint(helpers, agent);

    // Whose sign-ins its browser carries, and what it is signed in to (personal-agent-browser.js).
    box.appendChild(el('div', 'agent-card-section', 'Browser'));
    var browser = el('div', 'agent-browser');
    box.appendChild(browser);
    if (window.laxAgentBrowser) window.laxAgentBrowser.paint(browser, agent, connectors);

    // The sites it may learn from without asking (personal-agent-trusted.js).
    box.appendChild(el('div', 'agent-card-section', 'Trusted sites'));
    var trusted = el('div', 'agent-trusted');
    box.appendChild(trusted);
    if (window.laxAgentTrusted) window.laxAgentTrusted.paint(trusted, agent);

    // What it may do without asking (personal-agent-permissions.js).
    box.appendChild(el('div', 'agent-card-section', 'Permissions'));
    var permissions = el('div', 'agent-permissions');
    box.appendChild(permissions);
    if (window.laxAgentPermissions) window.laxAgentPermissions.paintAgent(permissions, agent);

    // What it has learned about how the user wants things done (personal-agent-notes.js).
    box.appendChild(el('div', 'agent-card-section', 'Notes'));
    var notes = el('div', 'agent-notes');
    box.appendChild(notes);
    if (window.laxAgentNotes) window.laxAgentNotes.paint(notes, agent);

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
      var patch = { name: name.value.trim(), icon: icon.value.trim(), instructions: instructions.value, jobs: window.laxAgentJobs.read(jobs) };
      // Not sent until the list has loaded: an unloaded list is not "all off".
      if (connectors.dataset.loaded) {
        patch.connectors = readConnectors(connectors);
        if (window.laxAgentConnectorTools) {
          var narrowedTools = window.laxAgentConnectorTools.read(connectors);
          // Only connectors still switched on keep a narrowing.
          patch.connectorTools = {};
          Object.keys(narrowedTools).forEach(function (id) { if (patch.connectors.indexOf(id) !== -1) patch.connectorTools[id] = narrowedTools[id]; });
        }
      }
      if (permissions.dataset.loaded) patch.freed = window.laxAgentPermissions.readAgent(permissions);
      if (tools.dataset.loaded) patch.tools = window.laxAgentTools.read(tools);
      var trustedList = window.laxAgentTrusted ? window.laxAgentTrusted.read(trusted) : undefined;
      if (trustedList) patch.trustedSites = trustedList;
      var helperList = window.laxAgentHelpers ? window.laxAgentHelpers.read(helpers) : undefined;
      if (helperList) patch.helpers = helperList;
      if (browser.dataset.loaded) { var b = window.laxAgentBrowser.read(browser); patch.browser = b.browser; if (b.blockedSites) patch.blockedSites = b.blockedSites; }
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

  // A run started or ended somewhere: whether an agent is working may have changed.
  var refreshTimer = null;
  function refreshSoon() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(function () { refreshTimer = null; refresh(); }, 400);
  }

  return { refresh: refresh, refreshSoon: refreshSoon, renderSection: renderSection, isAgentChat: isAgentChat, ofChat: ofChat, openById: openById, create: create, openSettings: openSettings };
})();
