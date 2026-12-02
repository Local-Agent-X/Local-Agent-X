// The New agent card's "start from what you have": a saved agent to turn into
// this personal agent (it keeps its name, icon and instructions) and one of
// your chats to keep as its chat, history and all (POST /api/personal-agents
// with fromAgent / chatId, routes/agents/personal.ts).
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

  function paint(box, fields, isAgentChat) {
    var from = select('Start from a saved agent', 'Nothing: a new agent');
    var chat = select('Its chat', 'A new chat');
    box.appendChild(from.wrap);
    box.appendChild(chat.wrap);
    ownChats(isAgentChat).forEach(function (c) { option(chat.node, c.id, c.title || c.id); });
    var saved = [];
    apiFetch('/api/agents/templates').then(function (res) { return res && res.ok ? res.json() : []; }).then(function (list) {
      saved = (Array.isArray(list) ? list : []).filter(function (t) { return !t.personal && String(t.id).indexOf('builtin-') !== 0; });
      saved.forEach(function (t) { option(from.node, t.id, (t.icon ? t.icon + ' ' : '') + t.name); });
    }).catch(function () { /* the choice stays "a new agent" */ });
    // A saved agent brings its name and instructions: the name field starts as
    // its name and can be changed ("Olivia" made into "Donna"), and the job
    // defaults to what it was described as.
    from.node.addEventListener('change', function () {
      var t = saved.filter(function (s) { return s.id === from.node.value; })[0];
      if (t) { fields.name.value = t.name; if (!fields.job.value.trim()) fields.job.value = t.description || ''; }
      fields.name.dispatchEvent(new Event('input'));
    });
    return function read() {
      var out = {};
      if (from.node.value) out.fromAgent = from.node.value;
      if (chat.node.value) out.chatId = chat.node.value;
      return out;
    };
  }

  return { paint: paint };
})();
