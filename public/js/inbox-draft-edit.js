// Edit on a personal agent's draft: change what it says before approving it.
// The box under the item shows the draft's text arguments (who it goes to, the
// subject, the message); Save sends only what changed (POST /api/inbox/edit,
// src/inbox/approvals.ts). The server keeps what the agent first wrote, checks
// that every argument keeps its kind, and the edited call still passes every
// check when Approve runs it. Nothing runs on Save.
(function () {
  function label(key) {
    var words = key.replace(/_/g, ' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
  }

  function isTextList(value) {
    return Array.isArray(value) && value.every(function (v) { return typeof v === 'string'; });
  }

  function closeEdit(row) {
    var box = row.querySelector('.notif-draft');
    if (box) box.remove();
  }

  function fieldFor(key, value) {
    var wrap = document.createElement('label');
    wrap.className = 'notif-draft-field';
    var name = document.createElement('span');
    name.className = 'notif-draft-label';
    name.textContent = label(key) + (isTextList(value) ? ' (one per line)' : '');
    var text = document.createElement('textarea');
    text.className = 'notif-reply-text';
    text.dataset.key = key;
    text.dataset.list = isTextList(value) ? '1' : '';
    text.value = isTextList(value) ? value.join('\n') : value;
    text.rows = Math.min(12, Math.max(1, text.value.split('\n').length, Math.ceil(text.value.length / 60)));
    wrap.appendChild(name);
    wrap.appendChild(text);
    return wrap;
  }

  /** What the user changed, as the arguments to send; empty when nothing did. */
  function changes(box, args) {
    var out = {};
    Array.prototype.forEach.call(box.querySelectorAll('textarea[data-key]'), function (text) {
      var key = text.dataset.key;
      var next = text.dataset.list
        ? text.value.split('\n').map(function (line) { return line.trim(); }).filter(Boolean)
        : text.value;
      if (JSON.stringify(next) !== JSON.stringify(args[key])) out[key] = next;
    });
    return out;
  }

  async function save(row, id, box, args, saveBtn) {
    var err = box.querySelector('.notif-reply-error');
    var edit = changes(box, args);
    if (Object.keys(edit).length === 0) { closeEdit(row); return; }
    saveBtn.disabled = true;
    try {
      var res = await apiFetch('/api/inbox/edit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: id, args: edit }),
      });
      var data = await res.json().catch(function () { return {}; });
      if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
      closeEdit(row);
      if (typeof loadInbox === 'function') loadInbox();
    } catch (e) {
      saveBtn.disabled = false;
      err.textContent = "Couldn't save the change: " + (e && e.message);
    }
  }

  async function openInboxDraft(row, id) {
    if (row.querySelector('.notif-draft')) { closeEdit(row); return; }
    var box = document.createElement('div');
    box.className = 'notif-reply notif-draft';
    box.addEventListener('click', function (ev) { ev.stopPropagation(); });
    row.appendChild(box);
    box.textContent = 'Loading the draft…';
    var draft = null;
    try {
      var res = await apiFetch('/api/inbox/draft?id=' + encodeURIComponent(id));
      draft = res.ok ? await res.json() : null;
    } catch (e) { draft = null; }
    box.textContent = '';
    var args = draft && draft.args ? draft.args : {};
    var keys = Object.keys(args).filter(function (key) { return typeof args[key] === 'string' || isTextList(args[key]); });
    if (!draft || keys.length === 0) {
      box.textContent = draft ? 'This draft has no text to change. Approve it as it is, or decline it.' : 'This draft cannot be changed any more.';
      return;
    }
    keys.forEach(function (key) { box.appendChild(fieldFor(key, args[key])); });
    var actions = document.createElement('div');
    actions.className = 'notif-reply-row';
    actions.innerHTML = '<button type="button" class="notif-btn notif-draft-save">Save changes</button>'
      + '<button type="button" class="notif-btn notif-draft-cancel">Cancel</button>'
      + '<span class="notif-reply-error" aria-live="polite"></span>';
    box.appendChild(actions);
    var saveBtn = actions.querySelector('.notif-draft-save');
    saveBtn.addEventListener('click', function () { save(row, id, box, args, saveBtn); });
    actions.querySelector('.notif-draft-cancel').addEventListener('click', function () { closeEdit(row); });
  }

  window.openInboxDraft = openInboxDraft;
}());
