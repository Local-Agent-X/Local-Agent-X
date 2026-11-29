// A personal agent's helper scripts, in its settings (agents/personal-helpers.ts):
// a program on this computer, the vault keys it gets, and whether it only
// reads or changes something. Saving the section approves each script exactly
// as it is now; a script changed afterwards will not run until it is saved
// again here.
//
// paint(container, agent) draws the section; read(container) gives the helpers
// to save, or undefined when the user did not touch the section (so saving the
// agent's other settings never re-approves a script that changed).
window.laxAgentHelpers = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function input(value, placeholder, cls) {
    var node = el('input', 'agent-card-input ' + cls);
    node.type = 'text'; node.value = value || ''; node.placeholder = placeholder;
    return node;
  }

  function row(container, helper) {
    var box = el('div', 'agent-helper');
    box.appendChild(input(helper.name, 'Name the agent calls it by, e.g. calendar', 'agent-helper-name'));
    box.appendChild(input(helper.description, 'What it does', 'agent-helper-description'));
    box.appendChild(input(helper.path, 'Full path of the script (.js, .py, .ps1 or .sh)', 'agent-helper-path'));
    box.appendChild(input((helper.secrets || []).join(', '), 'Vault keys it gets, e.g. GOOGLE_CAL_KEY, TRELLO_KEY', 'agent-helper-secrets'));
    var kind = el('label', 'agent-connector-action');
    var changes = el('input', 'agent-helper-changes');
    changes.type = 'checkbox';
    changes.checked = !!helper.changes;
    kind.appendChild(changes);
    kind.appendChild(el('span', '', 'It changes things (adds events, moves cards). Off: it only reads.'));
    box.appendChild(kind);
    var remove = el('button', 'own-copy-btn quiet', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', function () { box.remove(); container.dataset.touched = '1'; });
    box.appendChild(remove);
    box.addEventListener('input', function () { container.dataset.touched = '1'; });
    return box;
  }

  function paint(container, agent) {
    container.textContent = '';
    container.appendChild(el('div', 'collab-card-note', 'Scripts this agent runs with your vault keys, with no shell. Saving here approves each script exactly as it is now: if a script changes later, it will not run until you save it here again. One that changes things asks you first unless the agent is free to change things in connected services.'));
    var list = el('div', 'agent-helpers-list');
    (agent.helpers || []).forEach(function (helper) { list.appendChild(row(container, helper)); });
    container.appendChild(list);
    var add = el('button', 'own-copy-btn quiet', '+ Add a helper');
    add.type = 'button';
    add.addEventListener('click', function () { list.appendChild(row(container, {})); container.dataset.touched = '1'; });
    container.appendChild(add);
  }

  function read(container) {
    if (!container.dataset.touched) return undefined;
    return Array.prototype.map.call(container.querySelectorAll('.agent-helper'), function (box) {
      var value = function (cls) { return box.querySelector('.' + cls).value.trim(); };
      return {
        name: value('agent-helper-name'),
        description: value('agent-helper-description'),
        path: value('agent-helper-path'),
        secrets: value('agent-helper-secrets').split(/[\s,]+/).filter(Boolean).map(function (s) { return s.toUpperCase(); }),
        changes: box.querySelector('.agent-helper-changes').checked,
      };
    }).filter(function (h) { return h.name || h.path; });
  }

  return { paint: paint, read: read };
})();
