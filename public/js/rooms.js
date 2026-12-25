// ── Rooms: the user and some of their agents working in one chat ──
//
// A room (src/rooms/) is a chat with a goal, which the user's main agent leads
// with their agents and the helpers it brings in; an agent @mentioned (by the
// user or another agent) answers directly. The server runs that; this module
// lists the rooms (the sidebar's Agents side, under the agents, and the Agents
// hub), makes and edits one, keeps a room's chat out of Conversations, and in
// a room's chat shows its goal and helpers above the composer, each helper
// with a button to keep it as an agent of the user's own.
//
// The server is the record (GET/POST/PATCH/DELETE /api/rooms); the list is
// re-read on `settings_changed {rooms}` (chat-ws-handler-misc.js).
//
// External deps: apiFetch (shared-api.js); chats, saveChats, renderSidebar,
// selectChat (app-state.js, app-sidebar-render.js, app-sidebar-actions.js);
// setSidebarMode, sidebarMode (sidebar-mode.js); laxPersonalAgents
// (personal-agents.js); laxAgentsHub (js/agents/hub.js); laxRoomTable
// (room-table.js).

var laxRooms = (function () {
  var rooms = [];
  var PLACEHOLDER_KEY = 'roomPlaceholder';

  function chatList() { return typeof chats !== 'undefined' && Array.isArray(chats) ? chats : []; }
  function active() { try { return window.activeChat || null; } catch (e) { return null; } }
  function ui() { return window.laxPersonalAgents.ui; }

  function ofChat(chatId) {
    for (var i = 0; i < rooms.length; i++) if (rooms[i].chatId === chatId) return rooms[i];
    return null;
  }
  function isRoomChat(chatId) { return !!ofChat(chatId); }

  /** A room's chat the server made is not in this page's list until it is added. */
  function adopt(room) {
    if (chatList().some(function (c) { return c.id === room.chatId; })) return false;
    var now = Date.now();
    chatList().unshift({ id: room.chatId, title: '# ' + room.title, messages: [], createdAt: now, updatedAt: now, _needsHydrate: true, _partial: true });
    return true;
  }

  function memberNames(room) {
    var agents = window.laxPersonalAgents ? window.laxPersonalAgents.list() : [];
    return room.members.map(function (id) { var a = agents.filter(function (x) { return x.id === id; })[0]; return a ? a.name : null; }).filter(Boolean);
  }

  function refresh() {
    if (typeof apiFetch !== 'function') return Promise.resolve();
    return apiFetch('/api/rooms').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      if (!data || !Array.isArray(data.rooms)) return;
      rooms = data.rooms;
      var added = rooms.map(adopt).some(Boolean);
      try { if (added && typeof saveChats === 'function') saveChats(); } catch (e) { /* the next sync lists them */ }
      try { if (typeof renderSidebar === 'function') renderSidebar(); else renderSection(); } catch (e) { renderSection(); }
      if (window.laxAgentsHub) window.laxAgentsHub.repaint();
    }).catch(function () { /* the next frame asks again */ });
  }

  function openRoom(room) {
    if (adopt(room)) { try { saveChats(); } catch (e) {} }
    if (typeof sidebarMode !== 'undefined' && sidebarMode === 'code' && typeof setSidebarMode === 'function') setSidebarMode('chat');
    if (typeof selectChat === 'function') selectChat(room.chatId);
    renderSection();
  }

  /** The sidebar's rooms, under the agents. */
  function renderSection() {
    paintComposer();
    paintStrip();
    paintTable();
    var list = document.getElementById('rooms-list');
    if (!list) return;
    list.textContent = '';
    var a = active();
    if (rooms.length === 0) { list.appendChild(ui().el('div', 'agents-empty', 'No rooms yet. + makes one.')); return; }
    rooms.forEach(function (room) {
      var on = !!a && a.id === room.chatId;
      var row = ui().el('div', 'chat-item agent-item' + (on ? ' active' : ''));
      row.setAttribute('role', 'button');
      row.setAttribute('tabindex', '0');
      row.setAttribute('aria-current', on ? 'true' : 'false');
      row.title = memberNames(room).join(', ');
      row.appendChild(ui().el('span', 'agent-icon', '#'));
      row.appendChild(ui().el('span', 'chat-title', room.title));
      row.addEventListener('click', function () { openRoom(room); });
      row.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRoom(room); } });
      list.appendChild(row);
    });
  }

  function agentList() { return window.laxPersonalAgents ? window.laxPersonalAgents.list() : []; }

  /** In a room's chat, everyone in it, left of the messages (room-table.js). */
  function paintTable() {
    if (!window.laxRoomTable) return;
    var a = active();
    window.laxRoomTable.paint(a ? ofChat(a.id) : null, agentList());
  }

  /** In a room's chat the composer says how to ask an agent; elsewhere it is as it was. */
  function paintComposer() {
    var input = document.getElementById('msg-input');
    if (!input) return;
    var a = active();
    var room = a ? ofChat(a.id) : null;
    if (room) {
      if (input.dataset[PLACEHOLDER_KEY] === undefined) input.dataset[PLACEHOLDER_KEY] = input.placeholder || '';
      input.placeholder = 'Tell the room what you need (its lead answers), or @ an agent';
    } else if (input.dataset[PLACEHOLDER_KEY] !== undefined) {
      input.placeholder = input.dataset[PLACEHOLDER_KEY];
      delete input.dataset[PLACEHOLDER_KEY];
    }
  }

  /** The agents to tick in a room's card: on for the room's members. */
  function agentPicker(box, members) {
    var u = ui();
    var pick = u.el('div', 'agent-connectors');
    box.appendChild(u.el('div', 'agent-card-section', 'Your agents in it (optional)'));
    box.appendChild(pick);
    var agents = window.laxPersonalAgents.list();
    if (agents.length === 0) pick.appendChild(u.el('div', 'collab-card-note', 'You have no agents yet. With a goal, the room brings in helpers for what the work needs.'));
    agents.forEach(function (agent) {
      var row = u.el('label', 'agent-connector-row');
      var tick = u.el('input');
      tick.type = 'checkbox';
      tick.value = agent.id;
      tick.checked = members.indexOf(agent.id) !== -1;
      row.appendChild(tick);
      row.appendChild(u.el('span', 'agent-connector-name', (agent.icon ? agent.icon + ' ' : '') + agent.name));
      pick.appendChild(row);
    });
    return function () {
      return Array.prototype.filter.call(pick.querySelectorAll('input[type=checkbox]'), function (t) { return t.checked; }).map(function (t) { return t.value; });
    };
  }

  /** The + (a new room), or a room's settings: its name, goal, agents, hand-offs and daily cap. */
  function create(room) {
    if (typeof apiFetch !== 'function' || !window.laxPersonalAgents) return;
    var u = ui();
    var box = u.card(room ? room.title + ' settings' : 'New room');
    box.appendChild(u.el('div', 'collab-card-note', 'Give the room a goal and your main agent leads it: it works out what the job needs, asks your agents, and brings in helpers (a Researcher, a Designer, …) when none of yours fits; you can keep a helper as an agent of your own. Write @ and an agent\u2019s name to ask one directly. Each agent keeps its own rules: anything it would send, post or delete waits for your yes.'));
    var name = u.field(box, 'Name', u.input(room ? room.title : '', 'Shop week', 80));
    var goal = u.field(box, 'Goal', u.area(room ? room.goal : '', 'Get the shop ready for Saturday\u2019s sale', 3, 2000));
    var members = agentPicker(box, room ? room.members : []);
    var hops = u.field(box, 'Hand-offs between agents before it is your turn again', u.input(String(room ? room.hopLimit : 3), '3', 2));
    var cap = u.field(box, 'Tokens its agents and helpers may use a day', u.input(String(room ? room.dailyTokenCap : 1000000), '1000000', 10));
    var actions = u.actions(box, room ? 'Save' : 'Create');
    actions.primary.addEventListener('click', function () {
      var body = { title: name.value.trim(), goal: goal.value.trim(), members: members(), hopLimit: Number(hops.value.trim() || '3'), dailyTokenCap: Number(cap.value.replace(/[,\s]/g, '') || '1000000') };
      var path = room ? '/api/rooms/' + encodeURIComponent(room.id) : '/api/rooms';
      u.send(room ? 'PATCH' : 'POST', path, body, actions).then(function (data) {
        if (!data || !data.room) return;
        u.closeCard();
        if (!room) { rooms.push(data.room); openRoom(data.room); }
        refresh();
      });
    });
    name.focus();
  }

  /** Keep a helper as an agent of the user's own (routes/agents/rooms.ts). */
  function keepHelper(room, helper, button) {
    button.disabled = true;
    apiFetch('/api/rooms/' + encodeURIComponent(room.id) + '/helpers/' + encodeURIComponent(helper.id) + '/keep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
      .then(function (res) { return res.json().then(function (data) { return { ok: res.ok, data: data }; }); })
      .then(function (out) {
        if (!out.ok) { button.disabled = false; button.title = out.data.error || 'Could not keep it'; window.alert(out.data.error || 'Could not keep it'); return; }
        if (window.laxPersonalAgents) window.laxPersonalAgents.refresh();
        refresh();
      })
      .catch(function () { button.disabled = false; });
  }

  /** Above a room's composer: its goal, its helpers (each can be kept as an agent), and its settings. */
  function paintStrip() {
    var wrapper = document.getElementById('input-wrapper');
    if (!wrapper) return;
    var strip = document.getElementById('room-strip');
    var a = active();
    var room = a ? ofChat(a.id) : null;
    if (!room) { if (strip) strip.remove(); return; }
    var u = ui();
    if (!strip) { strip = u.el('div', 'room-strip'); strip.id = 'room-strip'; wrapper.parentNode.insertBefore(strip, wrapper); }
    strip.textContent = '';
    if (window.laxRoomTable) strip.appendChild(window.laxRoomTable.faces(room, agentList()));
    var goal = strip.appendChild(u.el('div', 'room-strip-goal', room.goal ? 'Goal: ' + room.goal : 'No goal yet: tell the room what it is for, or @mention an agent.'));
    goal.title = room.goal || '';
    var settings = strip.appendChild(u.el('button', 'room-strip-btn', 'Settings'));
    settings.type = 'button';
    settings.addEventListener('click', function () { create(room); });
    room.helpers.forEach(function (helper) {
      var chip = strip.appendChild(u.el('span', 'room-helper'));
      chip.title = helper.job;
      chip.appendChild(u.el('span', 'room-helper-name', helper.name + ' (helper)'));
      var keep = chip.appendChild(u.el('button', 'room-strip-btn', 'Keep as agent'));
      keep.type = 'button';
      keep.addEventListener('click', function () { keepHelper(room, helper, keep); });
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refresh);
    else refresh();
  }

  /** The agents an @ in this room can ask (chat-slash-popup.js): its members,
   *  then the user's other agents, who join the room when mentioned. */
  function mentionable(chatId) {
    var room = ofChat(chatId);
    var agents = window.laxPersonalAgents ? window.laxPersonalAgents.list() : [];
    if (!room) return [];
    var row = function (agent, inRoom) {
      return { name: agent.name, description: (agent.icon ? agent.icon + ' ' : '') + (agent.description || ''), category: inRoom ? 'In this room' : 'Joins when asked' };
    };
    var members = agents.filter(function (a) { return room.members.indexOf(a.id) !== -1; }).map(function (a) { return row(a, true); });
    var helpers = room.helpers.map(function (h) { return { name: h.name, description: h.job, category: 'In this room' }; });
    var others = agents.filter(function (a) { return room.members.indexOf(a.id) === -1; }).map(function (a) { return row(a, false); });
    return members.concat(helpers, others);
  }

  return {
    refresh: refresh, renderSection: renderSection, create: create, open: openRoom, ofChat: ofChat, isRoomChat: isRoomChat, mentionable: mentionable,
    /** The rooms, with their members' names (the Agents hub draws them). */
    list: function () { return rooms.map(function (r) { return Object.assign({}, r, { memberNames: memberNames(r) }); }); },
  };
})();
