// ── A room's chat as a meeting: everyone in it, face and name ──
//
// In a room's chat (rooms.js) every agent there has a seat: the user's agents
// in it, by their picture (else their icon; agent-face.js), and the helpers
// the lead brought in, by a face made from their name, since a helper has no
// picture of its own. A seat glows while that agent is working. Where the
// chat is wide, the seats sit in the space left of the messages, as the
// single face does in an agent's own chat; the room's strip above the
// composer always shows them small, so a narrow window sees who is there.
// A click on an agent's seat opens its settings.
//
// External deps: laxAgentFace (agent-face.js); laxAgentSettings
// (personal-agent-settings.js); window.laxRoomTable.

var laxRoomTable = (function () {
  /** The colours a helper's face is drawn in, picked by its name. */
  var TINTS = ['#5b8def', '#e0765b', '#3fa37a', '#a66bd6', '#d49a2a', '#2fa3b5', '#d0607f'];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** Everyone in the room, in seat order: its agents, then its helpers. */
  function seats(room, agents) {
    var members = room.members.map(function (id) { return agents.filter(function (a) { return a.id === id; })[0]; })
      .filter(Boolean)
      .map(function (agent) { return { kind: 'agent', name: agent.name, role: 'Agent', agent: agent, working: !!agent.working }; });
    var helpers = (room.helpers || []).map(function (helper) {
      return { kind: 'helper', name: helper.name, role: 'Helper', job: helper.job, working: false };
    });
    return members.concat(helpers);
  }

  /** Up to two letters of a name: "Label designer" is LD, "Researcher" RE. */
  function initials(name) {
    var words = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
    return (words[0] || '?').slice(0, 2).toUpperCase();
  }

  function tint(name) {
    var n = 0;
    for (var i = 0; i < name.length; i++) n = (n * 31 + name.charCodeAt(i)) >>> 0;
    return TINTS[n % TINTS.length];
  }

  /** Draw a seat's face into `face`: an agent's picture or icon, a helper's initials. */
  function paintFace(face, seat) {
    if (seat.kind === 'agent') {
      if (window.laxAgentFace) window.laxAgentFace.paint(face, seat.agent);
      else face.textContent = seat.agent.icon || '\u{1F9D1}';
      return;
    }
    face.classList.add('room-face-initials');
    face.style.background = tint(seat.name);
    face.textContent = initials(seat.name);
  }

  function openSettings(seat) {
    if (seat.kind === 'agent' && window.laxAgentSettings) window.laxAgentSettings.openCard(seat.agent);
  }

  function seatTitle(seat) {
    var who = seat.kind === 'agent' ? seat.name + (seat.working ? ' is working' : '') : seat.name + ' (helper): ' + seat.job;
    return seat.kind === 'agent' ? who + ' · open its settings' : who;
  }

  /** One seat: a button for an agent (its settings), a plain tile for a helper. */
  function seatNode(seat, cls) {
    var node = el(seat.kind === 'agent' ? 'button' : 'div', cls + (seat.working ? ' working' : ''));
    if (seat.kind === 'agent') { node.type = 'button'; node.addEventListener('click', function () { openSettings(seat); }); }
    node.title = seatTitle(seat);
    node.setAttribute('aria-label', seatTitle(seat));
    return node;
  }

  /** The seats left of a room's messages; hidden (and emptied) in any other chat. */
  function paint(room, agents) {
    var table = document.getElementById('room-table');
    if (!table) return;
    table.hidden = !room;
    table.textContent = '';
    if (!room) return;
    var all = seats(room, agents);
    table.classList.toggle('crowded', all.length > 3);
    table.appendChild(el('div', 'room-table-title', all.length ? 'In this room' : 'No one here yet'));
    all.forEach(function (seat) {
      var node = table.appendChild(seatNode(seat, 'room-seat'));
      paintFace(node.appendChild(el('span', 'agent-face room-seat-face')), seat);
      node.appendChild(el('span', 'room-seat-name', seat.name));
      node.appendChild(el('span', 'room-seat-role', seat.working ? 'Working…' : seat.role));
    });
  }

  /** The same seats, small and overlapping, at the start of the room's strip. */
  function faces(room, agents) {
    var row = el('span', 'room-strip-faces');
    seats(room, agents).forEach(function (seat) {
      var node = row.appendChild(seatNode(seat, 'room-strip-face'));
      paintFace(node.appendChild(el('span', 'agent-face')), seat);
    });
    return row;
  }

  return { paint: paint, faces: faces, seats: seats, initials: initials };
})();
try { window.laxRoomTable = laxRoomTable; } catch (e) { /* no window: a test */ }
