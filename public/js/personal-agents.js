// ── Personal agents: the sidebar's Agents section and an agent's settings ──
//
// A personal agent (src/agents/personal.ts) is a standing teammate with one
// chat of its own. The sidebar lists them under Pinned; the + makes one; a
// click opens its chat. In that chat the toolbar shows a menu button that
// opens the agent's settings (personal-agent-settings.js, which the Agents hub
// also draws in place).
//
// The server is the record (GET/POST/PATCH/DELETE /api/personal-agents). The
// list is re-read on a `settings_changed {personalAgents}` frame, so another
// tab's change shows here. An agent's chat is left out of Conversations
// (app-sidebar-render.js asks isAgentChat).
//
// External deps: apiFetch (shared-api.js); chats, saveChats, renderSidebar,
// selectChat (app-state.js, app-sidebar-render.js, app-sidebar-actions.js);
// setSidebarMode, sidebarMode (sidebar-mode.js); laxAgentSettings
// (personal-agent-settings.js).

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
    chatList().unshift({ id: agent.chatId, title: agent.name, messages: [], createdAt: now, updatedAt: now, _needsHydrate: true, _partial: true });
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
      // The Agents hub draws the same list (js/agents/hub.js).
      if (window.laxAgentsHub) window.laxAgentsHub.repaint();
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
      // Its picture, else its icon (agent-face.js).
      var icon = row.appendChild(el('span', 'agent-icon agent-face', agent.icon || '\u{1F464}'));
      if (window.laxAgentFace) window.laxAgentFace.paint(icon, agent);
      row.appendChild(el('span', 'chat-title', agent.name));
      // Working: a run of it is under way, or its chat is mid-reply.
      var busy = agent.working || (typeof isChatActive === 'function' && agent.chatId && isChatActive(agent.chatId));
      // How many of its inbox items are waiting for the user (inbox-agents.js): then its dot
      // blinks in the attention colour (app.css --attention), not the accent it works in.
      var waiting = typeof agentWaitingCount === 'function' ? agentWaitingCount(agent.id) : 0;
      if (busy || waiting > 0) { row.appendChild(el('span', 'chat-dot ' + (waiting > 0 ? 'needs-you' : 'active-pulse'))); row.title = agent.name + (waiting > 0 ? ' needs you' : ' is working'); }
      if (waiting > 0) {
        var count = row.appendChild(el('span', 'agent-waiting', waiting > 99 ? '99+' : String(waiting)));
        count.title = waiting === 1 ? '1 waiting for your answer' : waiting + ' waiting for your answer';
        count.setAttribute('aria-label', count.title);
      }
      row.addEventListener('click', function () { openAgent(agent); });
      row.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openAgent(agent); } });
      // Dragged (or Alt+arrow) into the user's own order (personal-agent-order.js).
      if (window.laxAgentOrder) window.laxAgentOrder.mark(row, agent.id);
      list.appendChild(row);
    });
    if (window.laxAgentOrder) window.laxAgentOrder.wire(list, '.agent-item[data-agent-id]', false);
  }

  /** The bottom bar's Agents button: a pulse while one works, the drafts waiting (sidebar-mode.js). */
  function paintTabBadge() {
    if (typeof paintAgentsButton !== 'function') return;
    var working = agents.some(function (agent) { return agent.working || (typeof isChatActive === 'function' && agent.chatId && isChatActive(agent.chatId)); });
    var waiting = typeof agentWaitingCount === 'function' ? agents.reduce(function (n, agent) { return n + agentWaitingCount(agent.id); }, 0) : 0;
    paintAgentsButton(working, waiting);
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
    var agent = a ? ofChat(a.id) : null;
    paintChatFace(agent);
    var btn = document.getElementById('agent-menu-btn');
    if (!btn) return;
    btn.style.display = agent ? '' : 'none';
    btn.title = agent ? agent.name + '’s settings' : '';
    // How many of this agent's inbox items are waiting for the user (inbox-agents.js).
    if (typeof paintAgentInboxPill === 'function') paintAgentInboxPill();
  }

  /** Who the open chat is with: the agent's picture and name at its top left. */
  function paintChatFace(agent) {
    var face = document.getElementById('agent-chat-face');
    if (!face) return;
    face.hidden = !agent;
    if (!agent) return;
    face.title = agent.name + '\u2019s settings';
    face.setAttribute('aria-label', agent.name + '\u2019s settings');
    face.querySelector('.agent-chat-face-name').textContent = agent.name;
    if (window.laxAgentFace) window.laxAgentFace.paint(face.querySelector('.agent-chat-face-pic'), agent);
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

  /** The error line and the Cancel / primary row; Cancel closes the card unless `onCancel` says otherwise. */
  function actions(box, primaryLabel, onCancel) {
    var error = el('div', 'collab-card-error');
    var row = el('div', 'collab-card-actions');
    var cancel = el('button', 'own-copy-btn quiet', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', onCancel || closeCard);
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

  /** The menu in an agent's chat: its settings, in a card (personal-agent-settings.js). */
  function openSettings() {
    var a = active();
    var agent = a ? ofChat(a.id) : null;
    if (agent && window.laxAgentSettings) window.laxAgentSettings.openCard(agent);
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

  return {
    refresh: refresh, refreshSoon: refreshSoon, renderSection: renderSection, isAgentChat: isAgentChat, ofChat: ofChat, openById: openById, create: create, openSettings: openSettings,
    /** The agents as last read from the server (the Agents hub draws them). */
    list: function () { return agents.slice(); },
    /** The card and form pieces the settings form and the hub build with. */
    ui: { el: el, card: card, closeCard: closeCard, field: field, input: input, area: area, actions: actions, send: send },
  };
})();
