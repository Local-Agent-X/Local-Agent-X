// ── Rooms: the user and some of their agents in one chat ──
//
// A room (src/rooms/) is a chat where the user talks with several of their
// personal agents at once. An agent answers when @mentioned, by the user or by
// another agent; after the room's hand-off limit the word comes back to the
// user. The server runs that; this module lists the rooms (the sidebar's
// Agents side, under the agents, and the Agents hub), makes one, and keeps a
// room's chat out of Conversations. In a room's chat the composer says how to
// ask an agent.
//
// The server is the record (GET/POST/PATCH/DELETE /api/rooms); the list is
// re-read on `settings_changed {rooms}` (chat-ws-handler-misc.js).
//
// External deps: apiFetch (shared-api.js); chats, saveChats, renderSidebar,
// selectChat (app-state.js, app-sidebar-render.js, app-sidebar-actions.js);
// setSidebarMode, sidebarMode (sidebar-mode.js); laxPersonalAgents
// (personal-agents.js); laxAgentsHub (js/agents/hub.js).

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
    chatList().unshift({ id: room.chatId, title: '# ' + room.title, messages: [], createdAt: now, updatedAt: now, _needsHydrate: true });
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
    if (typeof sidebarMode !== 'undefined' && sidebarMode !== 'agents' && typeof setSidebarMode === 'function') setSidebarMode('agents');
    if (typeof selectChat === 'function') selectChat(room.chatId);
    renderSection();
  }

  /** The sidebar's rooms, under the agents. */
  function renderSection() {
    paintComposer();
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

  /** In a room's chat the composer says how to ask an agent; elsewhere it is as it was. */
  function paintComposer() {
    var input = document.getElementById('msg-input');
    if (!input) return;
    var a = active();
    var room = a ? ofChat(a.id) : null;
    if (room) {
      if (input.dataset[PLACEHOLDER_KEY] === undefined) input.dataset[PLACEHOLDER_KEY] = input.placeholder || '';
      var names = memberNames(room);
      input.placeholder = 'Message the room. @' + (names[0] || 'name') + ' asks an agent';
    } else if (input.dataset[PLACEHOLDER_KEY] !== undefined) {
      input.placeholder = input.dataset[PLACEHOLDER_KEY];
      delete input.dataset[PLACEHOLDER_KEY];
    }
  }

  /** The + : a name, the agents in it, and how many hand-offs before it is the user's turn again. */
  function create() {
    if (typeof apiFetch !== 'function' || !window.laxPersonalAgents) return;
    var u = ui();
    var box = u.card('New room');
    box.appendChild(u.el('div', 'collab-card-note', 'A chat with several of your agents. Each keeps its own instructions, connectors and approval rules. An agent answers when you @mention it, and can @mention another; after the hand-off limit it is your turn again. @mentioning an agent who is not in the room brings it in.'));
    var name = u.field(box, 'Name', u.input('', 'Shop week', 80));
    var pick = u.el('div', 'agent-connectors');
    box.appendChild(u.el('div', 'agent-card-section', 'Agents in it'));
    box.appendChild(pick);
    var agents = window.laxPersonalAgents.list();
    if (agents.length === 0) pick.appendChild(u.el('div', 'collab-card-note', 'Make an agent first: a room is for your agents.'));
    agents.forEach(function (agent) {
      var row = u.el('label', 'agent-connector-row');
      var tick = u.el('input');
      tick.type = 'checkbox';
      tick.value = agent.id;
      row.appendChild(tick);
      row.appendChild(u.el('span', 'agent-connector-name', (agent.icon ? agent.icon + ' ' : '') + agent.name));
      pick.appendChild(row);
    });
    var hops = u.field(box, 'Hand-offs between agents before it is your turn again', u.input('3', '3', 2));
    var actions = u.actions(box, 'Create');
    actions.primary.addEventListener('click', function () {
      var members = Array.prototype.filter.call(pick.querySelectorAll('input[type=checkbox]'), function (t) { return t.checked; }).map(function (t) { return t.value; });
      var body = { title: name.value.trim(), members: members, hopLimit: Number(hops.value.trim() || '3') };
      u.send('POST', '/api/rooms', body, actions).then(function (data) {
        if (!data || !data.room) return;
        u.closeCard();
        rooms.push(data.room);
        openRoom(data.room);
        refresh();
      });
    });
    name.focus();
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
    var others = agents.filter(function (a) { return room.members.indexOf(a.id) === -1; }).map(function (a) { return row(a, false); });
    return members.concat(others);
  }

  return {
    refresh: refresh, renderSection: renderSection, create: create, open: openRoom, ofChat: ofChat, isRoomChat: isRoomChat, mentionable: mentionable,
    /** The rooms, with their members' names (the Agents hub draws them). */
    list: function () { return rooms.map(function (r) { return Object.assign({}, r, { memberNames: memberNames(r) }); }); },
  };
})();
