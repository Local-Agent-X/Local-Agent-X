// ── A personal agent's tools, by capability ──
//
// The settings menu's Tools section and the New agent card's picker. The
// server groups the tools an agent may be given into a dozen capabilities
// (GET /api/personal-agents/capabilities, src/agents/personal-capabilities.ts):
// each is one switch, which opens to its tools for a one-tool change, and a
// search box finds a tool by name or by what it does. The starting kit is
// always on. A sensitive capability (a shell, a phone) is marked and is never
// ticked for the user by a suggestion.
//
// paint(box, agent) draws the section and marks it loaded; read(box) gives the
// tool list to save (PATCH tools). pick(box, description) asks the server what
// a job needs (POST suggest-capabilities) and draws the picker; readPicked(box)
// gives the capability ids for POST /api/personal-agents.
//
// External deps: apiFetch (shared-api.js).
window.laxAgentTools = (function () {
  var catalog = null;

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function load() {
    if (catalog) return Promise.resolve(catalog);
    return apiFetch('/api/personal-agents/capabilities').then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      catalog = data && Array.isArray(data.capabilities) ? data.capabilities : [];
      return catalog;
    });
  }

  function checkbox(checked, disabled) {
    var box = el('input');
    box.type = 'checkbox';
    box.checked = !!checked;
    box.disabled = !!disabled;
    return box;
  }

  /** A capability's switch shows all, some or none of its tools. */
  function syncSwitch(group) {
    var boxes = group.querySelectorAll('.agent-tool-row input');
    var on = Array.prototype.filter.call(boxes, function (b) { return b.checked; }).length;
    var sw = group.querySelector('.agent-capability-switch');
    sw.checked = on > 0 && on === boxes.length;
    sw.indeterminate = on > 0 && on < boxes.length;
    group.querySelector('.agent-capability-count').textContent = boxes.length === 1 ? '1 tool' : (on > 0 && on < boxes.length ? on + ' of ' : '') + boxes.length + ' tools';
  }

  /** A tool in two capabilities is one choice: its boxes move together. */
  function syncTool(root, name, checked) {
    Array.prototype.forEach.call(root.querySelectorAll('.agent-tool-row input'), function (b) {
      if (b.value === name) b.checked = checked;
    });
    Array.prototype.forEach.call(root.querySelectorAll('.agent-capability'), syncSwitch);
  }

  function group(root, capability, held) {
    var wrap = el('div', 'agent-capability' + (capability.sensitive ? ' sensitive' : ''));
    wrap.dataset.capability = capability.id;
    var head = el('label', 'agent-capability-head');
    var sw = checkbox(false, capability.base);
    sw.className = 'agent-capability-switch';
    head.appendChild(sw);
    var text = el('span', 'agent-capability-text');
    text.appendChild(el('span', 'agent-capability-name', capability.label + (capability.base ? ' (always)' : '')));
    text.appendChild(el('span', 'agent-card-label', capability.help + (capability.sensitive ? ' Choose this one yourself: it reaches past the agent’s other limits.' : '')));
    head.appendChild(text);
    var more = el('button', 'agent-capability-count');
    more.type = 'button';
    head.appendChild(more);
    wrap.appendChild(head);
    var tools = el('div', 'agent-tool-list');
    tools.hidden = true;
    capability.tools.forEach(function (tool) {
      var row = el('label', 'agent-tool-row');
      var b = checkbox(capability.base || held(tool.name), capability.base);
      b.value = tool.name;
      b.addEventListener('change', function () { syncTool(root, tool.name, b.checked); });
      row.appendChild(b);
      row.appendChild(el('code', '', tool.name));
      if (tool.does) row.appendChild(el('span', 'agent-card-label', tool.does));
      row.dataset.search = (tool.name + ' ' + (tool.does || '') + ' ' + capability.label).toLowerCase();
      tools.appendChild(row);
    });
    wrap.appendChild(tools);
    more.addEventListener('click', function (e) { e.preventDefault(); tools.hidden = !tools.hidden; });
    sw.addEventListener('change', function () {
      Array.prototype.forEach.call(tools.querySelectorAll('input'), function (b) { syncTool(root, b.value, sw.checked); });
    });
    return wrap;
  }

  /** The search box: shows the tools whose name or purpose matches, opened. */
  function search(root) {
    var find = el('input', 'agent-card-input agent-tool-search');
    find.type = 'search';
    find.placeholder = 'Find a tool';
    find.addEventListener('input', function () {
      var q = find.value.trim().toLowerCase();
      Array.prototype.forEach.call(root.querySelectorAll('.agent-capability'), function (g) {
        var rows = g.querySelectorAll('.agent-tool-row');
        var hits = 0;
        Array.prototype.forEach.call(rows, function (row) {
          var hit = !q || row.dataset.search.indexOf(q) !== -1;
          row.hidden = !hit;
          if (hit) hits++;
        });
        g.hidden = !!q && hits === 0;
        g.querySelector('.agent-tool-list').hidden = !q;
      });
    });
    return find;
  }

  function draw(box, caps, held) {
    box.textContent = '';
    var list = el('div', 'agent-capabilities');
    box.appendChild(search(list));
    caps.forEach(function (c) { list.appendChild(group(list, c, held)); });
    box.appendChild(list);
    Array.prototype.forEach.call(list.querySelectorAll('.agent-capability'), syncSwitch);
    return list;
  }

  /** The settings menu's Tools section for this agent. */
  function paint(box, agent) {
    box.appendChild(el('div', 'collab-card-note', 'Loading…'));
    load().then(function (caps) {
      var on = agent.tools || [];
      draw(box, caps, function (name) { return on.indexOf(name) !== -1; });
      box.dataset.loaded = '1';
    }).catch(function () { box.textContent = 'Could not load the tools.'; });
  }

  /** The tools ticked, each once, to save. */
  function read(box) {
    var names = {};
    Array.prototype.forEach.call(box.querySelectorAll('.agent-tool-row input'), function (b) { if (b.checked) names[b.value] = true; });
    return Object.keys(names);
  }

  /** The New agent card: what a model suggests for the described job, ticked
   *  (a sensitive one is shown with its reason but left for the user to tick). */
  function pick(box, description) {
    box.textContent = '';
    box.appendChild(el('div', 'collab-card-note', 'Working out what it needs…'));
    var suggested = apiFetch('/api/personal-agents/suggest-capabilities', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: description }),
    }).then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      return data && Array.isArray(data.suggestions) ? data.suggestions : [];
    }).catch(function () { return []; });
    return Promise.all([load(), suggested]).then(function (both) {
      var caps = both[0];
      var picks = {};
      both[1].forEach(function (s) { picks[s.id] = s; });
      box.textContent = '';
      box.appendChild(el('div', 'collab-card-note', both[1].length
        ? 'Suggested from what you described. Untick what it does not need, tick what it does; you can change these later in its settings.'
        : 'No suggestion came back. Tick what it needs; you can change these later in its settings.'));
      var list = el('div', 'agent-capabilities');
      caps.forEach(function (c) {
        var row = el('label', 'agent-capability-head' + (c.sensitive ? ' sensitive' : ''));
        var b = checkbox(c.base || (picks[c.id] && !c.sensitive), c.base);
        b.value = c.id;
        b.className = 'agent-pick';
        row.appendChild(b);
        var text = el('span', 'agent-capability-text');
        text.appendChild(el('span', 'agent-capability-name', c.label + (c.base ? ' (always)' : '')));
        var why = picks[c.id] && picks[c.id].why ? 'Suggested: ' + picks[c.id].why + '. ' : '';
        text.appendChild(el('span', 'agent-card-label', why + c.help + (c.sensitive ? ' Choose this one yourself: it reaches past the agent’s other limits.' : '')));
        row.appendChild(text);
        list.appendChild(row);
      });
      box.appendChild(list);
      box.dataset.loaded = '1';
    });
  }

  /** The capabilities ticked on the New agent card, the starting kit left out. */
  function readPicked(box) {
    return Array.prototype.filter.call(box.querySelectorAll('input.agent-pick'), function (b) { return b.checked && !b.disabled; })
      .map(function (b) { return b.value; });
  }

  return { paint: paint, read: read, pick: pick, readPicked: readPicked };
})();
