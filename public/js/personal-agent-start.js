// The New agent card's "start from what you have": a role to start from, and
// one of your chats to keep as its chat, history and all (POST
// /api/personal-agents with fromAgent / chatId, routes/agents/personal.ts).
//
// The roles are the same list as the Agents hub's Roles for hand-offs: those
// built into LAX, then your own (saved by you or by a chat). Under a name of
// its own the agent is a copy of the role, which stays a role; one of your
// roles kept under its own name becomes the agent (agents/personal-convert.ts).
// The card says which before you create it. "New role…" opens the hub's role
// form, for a role to start from later.
//
// paint(box, fields, isAgentChat) adds the two choices to the card and returns
// read(), which gives the extra fields for the request.
window.laxAgentStart = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function select(label, first) {
    var wrap = el('label', 'agent-card-field');
    wrap.appendChild(el('span', 'agent-card-label', label));
    var node = el('select', 'agent-card-input');
    var none = el('option', '', first);
    none.value = '';
    node.appendChild(none);
    wrap.appendChild(node);
    return { wrap: wrap, node: node };
  }

  function option(node, value, text) {
    var opt = el('option', '', text);
    opt.value = value;
    node.appendChild(opt);
  }

  /** The user's own chats that belong to no agent, newest first. */
  function ownChats(isAgentChat) {
    var list = typeof chats !== 'undefined' && Array.isArray(chats) ? chats : [];
    return list.filter(function (c) { return /^(chat|mobile)-/.test(c.id) && !isAgentChat(c.id); });
  }

  var NEW_ROLE = '__new-role';

  /** The roles, built into LAX first, then the user's own, under a heading each. */
  function fillRoles(node, roles) {
    [['Built into LAX', true], ['Your roles', false]].forEach(function (group) {
      var mine = roles.filter(function (t) { return !!t.builtIn === group[1]; });
      if (mine.length === 0) return;
      var head = el('optgroup');
      head.label = group[0];
      mine.forEach(function (t) { option(head, t.id, (t.icon ? t.icon + ' ' : '') + t.name); });
      node.appendChild(head);
    });
    option(node, NEW_ROLE, 'New role…');
  }

  /** Leave the card for the hub's role form. */
  function openRoleForm() {
    if (window.laxPersonalAgents) window.laxPersonalAgents.ui.closeCard();
    if (typeof navigate === 'function') navigate('agents');
    setTimeout(function () {
      var shelf = document.getElementById('hub-roles');
      if (shelf) shelf.open = true;
      if (typeof window.showTemplateForm === 'function') window.showTemplateForm();
    }, 300);
  }

  /** What creating the agent will do with the role picked, said before it happens. */
  function sayWhat(note, role, name) {
    if (!role) { note.textContent = ''; return; }
    var keeps = !name || name.toLowerCase() === role.name.toLowerCase();
    if (role.builtIn) note.textContent = 'Give it a name of its own. It starts with the ' + role.name + ' role\u2019s instructions, and the role stays built in.';
    else if (keeps) note.textContent = 'Keeping the name "' + role.name + '": the role becomes this agent and leaves the roles. Give it a new name to keep the role for hand-offs.';
    else note.textContent = 'A new agent with the ' + role.name + ' role\u2019s icon and instructions; the role stays for hand-offs.';
  }

  function paint(box, fields, isAgentChat) {
    var from = select('Start from a role', 'Nothing: a new agent');
    var note = el('div', 'collab-card-note');
    var chat = select('Its chat', 'A new chat');
    box.appendChild(from.wrap);
    box.appendChild(note);
    box.appendChild(chat.wrap);
    ownChats(isAgentChat).forEach(function (c) { option(chat.node, c.id, c.title || c.id); });
    var roles = [];
    apiFetch('/api/agents/templates').then(function (res) { return res && res.ok ? res.json() : []; }).then(function (list) {
      roles = (Array.isArray(list) ? list : []).filter(function (t) { return !t.personal; });
      fillRoles(from.node, roles);
    }).catch(function () { /* the choice stays "a new agent" */ });
    var picked = function () { return roles.filter(function (t) { return t.id === from.node.value; })[0]; };
    // One of your roles starts under its own name (it becomes the agent unless you
    // rename it); a built-in one needs a name of its own. The job defaults to
    // what the role was described as.
    from.node.addEventListener('change', function () {
      if (from.node.value === NEW_ROLE) { openRoleForm(); return; }
      var t = picked();
      if (t) {
        if (!t.builtIn) fields.name.value = t.name;
        else if (roles.some(function (r) { return r.name === fields.name.value; })) fields.name.value = '';
        if (!fields.job.value.trim()) fields.job.value = t.description || '';
      }
      sayWhat(note, t, fields.name.value.trim());
      fields.name.dispatchEvent(new Event('input'));
    });
    fields.name.addEventListener('input', function () { sayWhat(note, picked(), fields.name.value.trim()); });
    return function read() {
      var out = {};
      if (from.node.value && from.node.value !== NEW_ROLE) out.fromAgent = from.node.value;
      if (chat.node.value) out.chatId = chat.node.value;
      return out;
    };
  }

  return { paint: paint };
})();
