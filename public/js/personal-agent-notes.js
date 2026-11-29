// ── A personal agent's notes, in its settings ──
//
// Notes in an agent's settings (personal-agents.js): what the agent has
// written down about how the user wants its jobs done, plus what the app noted
// when the user changed one of its drafts. The user reads them here and edits
// them as plain text; the agent reads them at the start of every chat and run.
// One agent's notes are that agent's only.
//
// GET / PUT /api/personal-agents/<id>/notes (src/routes/agents/personal-notes.ts).
// Saved with their own button, not with the card: the notes are a document the
// agent also writes to, so a save sends exactly the text on screen.
//
// External deps: apiFetch (shared-api.js).

var laxAgentNotes = (function () {
  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function paint(container, agent) {
    container.textContent = '';
    container.appendChild(el('div', 'collab-card-note', 'What ' + agent.name + ' has learned about how you want its jobs done. It reads these at the start of every chat and run, and adds to them as you correct it. Edit or remove anything.'));
    var text = el('textarea', 'agent-card-input agent-notes-text');
    text.rows = 8;
    text.placeholder = 'Nothing noted yet.';
    text.disabled = true;
    container.appendChild(text);
    var row = el('div', 'agent-notes-row');
    var save = el('button', 'own-copy-btn quiet', 'Save notes');
    save.type = 'button';
    save.disabled = true;
    var status = el('span', 'agent-card-label');
    row.appendChild(save);
    row.appendChild(status);
    container.appendChild(row);
    var path = '/api/personal-agents/' + encodeURIComponent(agent.id) + '/notes';
    var saved = '';

    apiFetch(path).then(function (res) { return res && res.ok ? res.json() : null; }).then(function (data) {
      if (!data) { status.textContent = 'Could not read the notes.'; return; }
      saved = data.notes || '';
      text.value = saved;
      if (data.max) text.maxLength = data.max;
      text.disabled = false;
    }).catch(function () { status.textContent = 'Could not read the notes.'; });

    text.addEventListener('input', function () { save.disabled = text.value === saved; status.textContent = ''; });
    save.addEventListener('click', function () {
      save.disabled = true;
      status.textContent = 'Saving…';
      apiFetch(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notes: text.value }) })
        .then(function (res) { return res.json().catch(function () { return {}; }).then(function (data) { return { ok: res.ok, data: data }; }); })
        .then(function (r) {
          if (!r.ok) { status.textContent = r.data.error || 'That did not work.'; save.disabled = false; return; }
          saved = r.data.notes || '';
          text.value = saved;
          status.textContent = 'Saved.';
        })
        .catch(function () { status.textContent = 'Could not reach the server.'; save.disabled = false; });
    });
  }

  return { paint: paint };
})();
