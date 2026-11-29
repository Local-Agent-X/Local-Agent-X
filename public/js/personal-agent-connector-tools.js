// Which of a connector's actions an agent may take: under each switched-on
// connector in an agent's settings, one switch per action (the Email
// connector: read, mark, file, Trash, send). Everything is on until the user
// turns one off; an action that is off is not this agent's at all, in its chat
// and in every scheduled job (agents/personal-connectors.ts).
//
// row(connector, agent) returns the switches for one connector (or null when it
// has a single action); read(list) gives { connectorId: [tool, ...] } for the
// connectors whose actions the user narrowed.
window.laxAgentConnectorTools = (function () {
  /** The Email connector's actions, in the words the user thinks in. Each is
   *  the tools that make it up. A tool not listed here is its own action. */
  var EMAIL_ACTIONS = [
    { label: 'Read and search mail', tools: ['email_read', 'email_search', 'email_read_message', 'email_folders'] },
    { label: 'Mark read or unread', tools: ['email_mark'] },
    { label: 'File into folders', tools: ['email_move'] },
    { label: 'Move to Trash', tools: ['email_delete'] },
    { label: 'Send', tools: ['email_send'] },
  ];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /** The connector's tools grouped into actions. */
  function actionsOf(connector) {
    var tools = connector.tools || [];
    var grouped = [];
    var used = {};
    EMAIL_ACTIONS.forEach(function (action) {
      var present = action.tools.filter(function (t) { return tools.indexOf(t) !== -1; });
      if (present.length === 0) return;
      present.forEach(function (t) { used[t] = true; });
      grouped.push({ label: action.label, tools: present });
    });
    tools.forEach(function (t) { if (!used[t]) grouped.push({ label: t.replace(/_/g, ' '), tools: [t] }); });
    return grouped;
  }

  function row(connector, agent) {
    var actions = actionsOf(connector);
    if (actions.length < 2) return null;
    var narrowed = (agent.connectorTools || {})[connector.id];
    var box = el('div', 'agent-connector-actions');
    box.dataset.connector = connector.id;
    actions.forEach(function (action) {
      var label = el('label', 'agent-connector-action');
      var check = el('input');
      check.type = 'checkbox';
      check.value = action.tools.join(',');
      check.checked = !narrowed || action.tools.every(function (t) { return narrowed.indexOf(t) !== -1; });
      label.appendChild(check);
      label.appendChild(el('span', '', action.label));
      box.appendChild(label);
    });
    return box;
  }

  function read(list) {
    var out = {};
    Array.prototype.forEach.call(list.querySelectorAll('.agent-connector-actions'), function (box) {
      var checks = box.querySelectorAll('input[type=checkbox]');
      var on = [];
      var all = true;
      Array.prototype.forEach.call(checks, function (check) {
        if (check.checked) on = on.concat(check.value.split(','));
        else all = false;
      });
      if (!all) out[box.dataset.connector] = on;
    });
    return out;
  }

  return { row: row, read: read };
})();
