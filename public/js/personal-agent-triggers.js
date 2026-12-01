// ── What else starts a personal agent's job: its triggers ──
//
// Under each job's schedule (personal-agent-jobs.js), "Also runs when": new
// mail, a page that changed, a new file in a folder, a webhook called. Each
// trigger is one line; `read` gives the list the server saves (the job's
// `triggers`, src/agents/job-trigger-parse.ts). A trigger's id is kept across
// saves, since what it has seen so far is keyed by it. What each trigger
// noticed last, and why one is not looking, comes from
// GET /api/personal-agents/<id>/triggers.
//
// External deps: apiJson (shared-api.js).

var laxAgentTriggers = (function () {
  var KINDS = [
    { kind: 'mail', label: 'New mail arrives' },
    { kind: 'page', label: 'A web page changes' },
    { kind: 'folder', label: 'A file lands in a folder' },
    { kind: 'webhook', label: 'A webhook is called' },
  ];

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function field(name, value, placeholder, width) {
    var node = el('input', 'agent-card-input agent-trigger-' + name);
    node.type = 'text'; node.value = value == null ? '' : String(value); node.placeholder = placeholder;
    if (width) node.style.maxWidth = width;
    node.setAttribute('aria-label', placeholder);
    return node;
  }

  /** The inputs one kind of trigger needs. */
  function fields(t) {
    if (t.kind === 'mail') return [field('mailbox', t.mailbox, 'Mailbox (blank: the first)', '12em'), field('from', t.from, 'From contains (optional)', '14em'), field('subject', t.subject, 'Subject contains (optional)', '14em'), field('every', t.everyMinutes, 'Check every N min (2.5+, default 5)', '14em')];
    if (t.kind === 'page') return [field('url', t.url, 'https://… the page to watch'), field('after', t.after, 'Only the part after… (optional)', '14em'), field('before', t.before, '…and before (optional)', '12em'), field('every', t.everyMinutes, 'Check every N min (2.5+, default 5)', '14em')];
    if (t.kind === 'folder') return [field('path', t.path, 'Full path of the folder')];
    var note = el('span', 'agent-card-label agent-trigger-hook');
    note.textContent = t.id ? 'POST to the address shown here once it loads.' : 'Save to get its address.';
    if (t.id) note.dataset.hookId = t.id;
    return [note];
  }

  function line(t) {
    var row = el('div', 'agent-trigger');
    row.dataset.kind = t.kind;
    if (t.id) row.dataset.triggerId = t.id;
    var kind = KINDS.filter(function (k) { return k.kind === t.kind; })[0];
    row.appendChild(el('span', 'agent-card-label agent-trigger-kind', kind ? kind.label : t.kind));
    fields(t).forEach(function (node) { row.appendChild(node); });
    var remove = el('button', 'own-copy-btn quiet', '×');
    remove.type = 'button';
    remove.title = 'Remove this trigger';
    remove.setAttribute('aria-label', 'Remove this trigger');
    remove.addEventListener('click', function () { row.remove(); });
    row.appendChild(remove);
    row.appendChild(el('div', 'agent-trigger-status'));
    return row;
  }

  /** The "Also runs when" block for one job row. */
  function paint(jobRow, job) {
    var box = el('div', 'agent-job-triggers');
    box.appendChild(el('span', 'agent-card-label', 'Also runs when:'));
    var list = el('div', 'agent-trigger-list');
    (job.triggers || []).forEach(function (t) { list.appendChild(line(t)); });
    box.appendChild(list);
    var add = el('select', 'agent-card-input agent-trigger-add');
    add.setAttribute('aria-label', 'Add a trigger');
    add.appendChild(el('option', '', '+ Add a trigger…')).value = '';
    KINDS.forEach(function (k) { var o = el('option', '', k.label); o.value = k.kind; add.appendChild(o); });
    add.addEventListener('change', function () {
      if (add.value) list.appendChild(line({ kind: add.value }));
      add.value = '';
    });
    box.appendChild(add);
    jobRow.appendChild(box);
  }

  function value(row, name) {
    var node = row.querySelector('.agent-trigger-' + name);
    return node ? node.value.trim() : '';
  }

  function read(jobRow) {
    return Array.prototype.map.call(jobRow.querySelectorAll('.agent-trigger'), function (row) {
      var t = { kind: row.dataset.kind };
      if (row.dataset.triggerId) t.id = row.dataset.triggerId;
      ['mailbox', 'from', 'subject', 'url', 'after', 'before', 'path'].forEach(function (name) { var v = value(row, name); if (v) t[name] = v; });
      var every = value(row, 'every');
      if (every) t.everyMinutes = Number(every);
      return t;
    });
  }

  /** Each trigger's last look and anything wrong, under its line. */
  function paintStatus(container, agent) {
    if (!agent || !agent.id || typeof apiJson !== 'function') return;
    apiJson('/api/personal-agents/' + encodeURIComponent(agent.id) + '/triggers').then(function (d) {
      var byId = (d && d.triggers) || {};
      // A webhook's public address: anything that can POST reaches it while
      // this computer is connected to its paired phone's broker.
      Array.prototype.forEach.call(container.querySelectorAll('.agent-trigger-hook[data-hook-id]'), function (note) {
        if (!d || !d.hookBase) return;
        note.textContent = 'POST to ' + d.hookBase + note.dataset.hookId + ' (works while this computer is paired with your phone; 64 KB at most). Treat the address like a password.';
      });
      Array.prototype.forEach.call(container.querySelectorAll('.agent-trigger'), function (row) {
        var s = byId[row.dataset.triggerId];
        var out = row.querySelector('.agent-trigger-status');
        if (!s || !out) return;
        var parts = [];
        if (s.lastFiredAt) parts.push('Last started the job ' + new Date(s.lastFiredAt).toLocaleString());
        else if (s.lastLookAt) parts.push('Last looked ' + new Date(s.lastLookAt).toLocaleTimeString());
        if (s.note) parts.push(s.note);
        out.textContent = parts.join(' · ');
        out.style.color = s.note ? 'var(--warn)' : 'var(--muted)';
      });
    }).catch(function () { /* the list still edits without its status */ });
  }

  return { paint: paint, read: read, paintStatus: paintStatus };
})();
