// ── A personal agent's jobs, in its settings ──
//
// One row per job in an agent's settings (personal-agents.js): what the job
// is, when it runs on its own, Run now, which of the agent's connectors a run
// of it holds, and what a run of it may do without asking
// (personal-agent-permissions.js). `read` turns the rows back into the jobs
// the server saves (PATCH /api/personal-agents/<id>).
//
// External deps: apiFetch (shared-api.js); laxAgentPermissions.

var laxAgentJobs = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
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

  /** One job: what it is, when it runs on its own, and what it may use then. */
  function row(job, agent) {
    var row = el('div', 'agent-job');
    row.dataset.jobId = job.id || '';
    row.dataset.savedName = job.name || '';
    var what = el('div', 'agent-job-row');
    var name = input(job.name, 'Email', 60);
    name.className += ' agent-job-name';
    what.appendChild(name);
    var purpose = area(job.purpose, 'What this job covers', 2, 2000);
    purpose.className += ' agent-job-purpose';
    what.appendChild(purpose);
    var remove = el('button', 'own-copy-btn quiet', '×');
    remove.type = 'button';
    remove.title = 'Remove this job';
    remove.setAttribute('aria-label', 'Remove this job');
    remove.addEventListener('click', function () { row.remove(); });
    what.appendChild(remove);
    row.appendChild(what);

    var when = el('div', 'agent-job-when');
    var schedule = input(job.schedule || '', 'Runs on its own: 0 8 * * * or 30m. Blank: only when asked', 120);
    schedule.className += ' agent-job-schedule';
    schedule.setAttribute('aria-label', 'Schedule');
    when.appendChild(schedule);
    var paused = el('label', 'agent-job-paused');
    var pausedBox = el('input');
    pausedBox.type = 'checkbox';
    pausedBox.className = 'agent-job-paused-box';
    pausedBox.checked = !!job.paused;
    paused.appendChild(pausedBox);
    paused.appendChild(el('span', 'agent-card-label', 'Paused'));
    when.appendChild(paused);
    if (job.id && agent) {
      var run = el('button', 'own-copy-btn quiet', 'Run now');
      run.type = 'button';
      run.title = 'Run this job in the background now. Its report lands in this chat; anything that sends or changes something waits for your approval.';
      run.addEventListener('click', function () {
        run.disabled = true;
        apiFetch('/api/personal-agents/' + encodeURIComponent(agent.id) + '/jobs/' + encodeURIComponent(job.id) + '/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
          .then(function (res) { run.textContent = res && res.ok ? 'Started' : 'Could not start'; })
          .catch(function () { run.textContent = 'Could not start'; });
      });
      when.appendChild(run);
    }
    row.appendChild(when);
    // What else starts it: new mail, a changed page, a file, a webhook (personal-agent-triggers.js).
    if (window.laxAgentTriggers) window.laxAgentTriggers.paint(row, job);
    // Which of the agent's connectors a run of this job holds; filled once they have loaded.
    var uses = el('div', 'agent-job-uses');
    uses.dataset.connectors = job.connectors ? JSON.stringify(job.connectors) : '';
    row.appendChild(uses);
    // What a run of this job may do without asking (personal-agent-permissions.js).
    if (window.laxAgentPermissions) window.laxAgentPermissions.paintJob(row, job);
    return row;
  }

  /** Under each job, the agent's connectors it uses when it runs on its own.
   *  All ticked means "whatever the agent has", so a connector switched on
   *  later is included; unticking one narrows the job to the rest. One that is
   *  not connected right now has no tick; `read` keeps it as the job had it. */
  function paintConnectors(jobs, agent, connected) {
    var has = agent.connectors || [];
    var mine = connected.filter(function (c) { return has.indexOf(c.id) !== -1; });
    var notShown = function (id) { return !mine.some(function (c) { return c.id === id; }); };
    Array.prototype.forEach.call(jobs.querySelectorAll('.agent-job-uses'), function (uses) {
      uses.textContent = '';
      uses.dataset.loaded = '1';
      var own = uses.dataset.connectors ? JSON.parse(uses.dataset.connectors) : null;
      uses.dataset.unshown = JSON.stringify((own || has).filter(notShown));
      // Ticks that leave some out, or no ticks at all, cannot lift the job's own list.
      if (own && (mine.length === 0 || has.some(notShown))) uses.dataset.limited = '1';
      if (mine.length === 0) return;
      uses.appendChild(el('span', 'agent-card-label', 'On its own it may use:'));
      mine.forEach(function (c) {
        var label = el('label', 'agent-job-use');
        var box = el('input');
        box.type = 'checkbox';
        box.value = c.id;
        box.checked = !own || own.indexOf(c.id) !== -1;
        label.appendChild(box);
        label.appendChild(el('span', 'agent-card-label', c.name));
        uses.appendChild(label);
      });
    });
  }

  /** Every job row and the job it holds, without the add-rows left blank. */
  function rows(list) {
    return Array.prototype.map.call(list.querySelectorAll('.agent-job'), function (row) {
      var job = { name: row.querySelector('.agent-job-name').value.trim(), purpose: row.querySelector('.agent-job-purpose').value.trim() };
      if (row.dataset.jobId) job.id = row.dataset.jobId;
      var schedule = row.querySelector('.agent-job-schedule').value.trim();
      var triggers = window.laxAgentTriggers ? window.laxAgentTriggers.read(row) : [];
      if (schedule) job.schedule = schedule;
      if (triggers.length > 0) job.triggers = triggers;
      if ((schedule || triggers.length > 0) && row.querySelector('.agent-job-paused-box').checked) job.paused = true;
      var uses = row.querySelector('.agent-job-uses');
      if (uses.dataset.loaded) {
        var boxes = Array.prototype.slice.call(uses.querySelectorAll('input[type=checkbox]'));
        var ticked = boxes.filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
        // All ticked is "whatever the agent has": nothing is sent, so nothing is pinned.
        if (ticked.length < boxes.length || uses.dataset.limited) job.connectors = ticked.concat(JSON.parse(uses.dataset.unshown));
      } else if (uses.dataset.connectors) {
        job.connectors = JSON.parse(uses.dataset.connectors);
      }
      if (window.laxAgentPermissions) job.freed = window.laxAgentPermissions.readJob(row);
      return { row: row, job: job };
    }).filter(function (entry) { return !untouched(entry.row, entry.job); });
  }

  /** A row "+ Add a job" drew and nobody filled in. A saved job is never one,
   *  however much of it was cleared: its own Remove button deletes it. */
  function untouched(row, job) {
    return !job.id && !job.name && !job.purpose && !job.schedule && !job.triggers && !job.connectors
      && !(job.freed && job.freed.actions.length) && !row.querySelector('.agent-job-paused-box').checked;
  }

  function read(list) {
    return rows(list).map(function (entry) { return entry.job; });
  }

  /** The first job with no description, which the server refuses: what to tell
   *  the user and the field to fill in. Null when every job has one. */
  function missingPurpose(list) {
    var entry = rows(list).filter(function (e) { return !e.job.purpose; })[0];
    if (!entry) return null;
    var name = entry.job.name || entry.row.dataset.savedName;
    return {
      message: (name ? 'The job "' + name + '"' : 'A job with no name') + ' needs a description. Under Jobs, say what it covers or remove it.',
      field: entry.row.querySelector('.agent-job-purpose'),
    };
  }

  return { row: row, paintConnectors: paintConnectors, read: read, missingPurpose: missingPurpose };
})();
