// ── Settings: mailboxes ──
//
// The user's mailboxes, in Tools & Integrations: the first one (set up on the
// Email card, renamed here) and any others, each with Test and Remove, and a
// form to add one. Backend: src/routes/bridges/mailboxes.ts. Passwords go
// straight to the encrypted vault, each under the mailbox's own name. The list
// repaints on a `settings_changed {mailboxes}` frame, so another open tab
// stays in step. Each personal agent then gets a switch per mailbox.
//
// External deps from shared-api.js: apiJson, apiPost, apiFetch

(function () {
  const FIELDS = [
    ['SMTP_HOST', 'Sending server (SMTP host)', 'smtp.fastmail.com'],
    ['SMTP_PORT', 'SMTP port', '587'],
    ['SMTP_USER', 'Login', 'you@example.com'],
    ['SMTP_FROM', 'From address', 'you@example.com'],
    ['IMAP_HOST', 'Reading server (IMAP host, optional)', 'imap.fastmail.com'],
    ['IMAP_PORT', 'IMAP port', '993'],
  ];

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const el = (id) => document.getElementById(id);

  function rowHtml(m) {
    const can = [m.canSend && 'sends', m.canRead && 'reads'].filter(Boolean).join(' and ') || 'missing settings';
    const remove = m.first ? '' : `<button type="button" class="btn btn-secondary btn-sm" data-mbx-remove="${esc(m.id)}">Remove</button>`;
    return `<div class="cat-row" style="cursor:default">
      <div class="cat-row-body">
        <span class="cat-row-name" data-mbx-name="${esc(m.id)}" data-mbx-label="${esc(m.label)}">${esc(m.label)}${m.first ? ' <span style="font-weight:400;color:var(--muted)">· first mailbox</span>' : ''}</span>
        <span style="font-size:.75rem;color:var(--muted)">${esc(m.addresses.join(', ') || 'no address')} · ${esc(can)}</span>
        <span data-mbx-result="${esc(m.id)}" style="font-size:.75rem;display:none"></span>
      </div>
      <button type="button" class="btn btn-secondary btn-sm" data-mbx-rename="${esc(m.id)}">Rename</button>
      <button type="button" class="btn btn-secondary btn-sm" data-mbx-test="${esc(m.id)}">Test</button>
      ${remove}
    </div>`;
  }

  async function draw() {
    const list = el('mailboxes-list');
    if (!list) return;
    let d;
    try { d = await apiJson('/api/email/mailboxes'); } catch { list.textContent = 'Could not load mailboxes.'; return; }
    const mailboxes = d.mailboxes || [];
    list.innerHTML = mailboxes.length
      ? mailboxes.map(rowHtml).join('')
      : '<div style="font-size:.8rem;color:var(--muted);padding:8px">No mailbox yet. Set up the first one on the Email card above, or add one below.</div>';
  }

  function showResult(id, ok, text) {
    const out = document.querySelector(`[data-mbx-result="${CSS.escape(id)}"]`);
    if (!out) return;
    out.style.display = '';
    out.style.color = ok ? 'var(--accent)' : 'var(--danger)';
    out.textContent = text;
  }

  async function test(id) {
    showResult(id, true, 'Testing…');
    const r = await apiPost(`/api/email/mailboxes/${encodeURIComponent(id)}/test`, {}).catch((e) => ({ ok: false, error: String(e) }));
    showResult(id, !!r.ok, r.ok ? `Works: ${r.statusText || 'connected'}` : (r.error || 'Failed'));
  }

  // Rename edits the name in place. Not window.prompt: the desktop app
  // (Electron 20+) turns prompt() off, so it returned null and Rename did nothing.
  function startRename(id) {
    const name = document.querySelector(`[data-mbx-name="${CSS.escape(id)}"]`);
    if (!name || document.querySelector(`[data-mbx-rename-form="${CSS.escape(id)}"]`)) return;
    const form = document.createElement('span');
    form.dataset.mbxRenameForm = id;
    form.style.cssText = 'display:flex;gap:6px;align-items:center';
    form.innerHTML = `<input class="field-input" data-mbx-rename-input="${esc(id)}" aria-label="New name for this mailbox" value="${esc(name.dataset.mbxLabel)}" style="flex:1;min-width:0"/>
      <button type="button" class="btn btn-primary btn-sm" data-mbx-rename-save="${esc(id)}">Save</button>
      <button type="button" class="btn btn-secondary btn-sm" data-mbx-rename-cancel="${esc(id)}">Cancel</button>`;
    name.style.display = 'none';
    name.after(form);
    const input = form.querySelector('input');
    input.focus();
    input.select();
  }

  async function saveRename(id) {
    const input = document.querySelector(`[data-mbx-rename-input="${CSS.escape(id)}"]`);
    if (!input) return;
    const label = input.value.trim();
    if (!label) { showResult(id, false, 'Type a name first.'); input.focus(); return; }
    const r = await apiPost(`/api/email/mailboxes/${encodeURIComponent(id)}`, { label });
    if (r.error) showResult(id, false, r.error); else draw();
  }

  async function remove(id) {
    if (!window.confirm('Remove this mailbox? Its settings and the passwords saved for it are deleted from this computer, and agents lose their switch for it. The mailbox itself is not touched.')) return;
    const r = await apiJson(`/api/email/mailboxes/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (r.error) showResult(id, false, r.error); else draw();
  }

  async function add() {
    const err = el('mbx-add-error');
    err.style.display = 'none';
    const values = {};
    for (const [key] of FIELDS) { const v = el(`mbx-${key}`).value.trim(); if (v) values[key] = v; }
    if (values.IMAP_HOST) values.IMAP_USER = values.SMTP_USER || '';
    const body = { label: el('mbx-label').value.trim(), values, smtpPassword: el('mbx-smtp-pass').value, imapPassword: el('mbx-imap-pass').value || el('mbx-smtp-pass').value };
    const r = await apiPost('/api/email/mailboxes', body);
    if (r.error) { err.textContent = r.error; err.style.display = ''; return; }
    for (const input of document.querySelectorAll('#mbx-add input')) input.value = '';
    await draw();
    test(r.id);
  }

  function formHtml() {
    const fields = FIELDS.map(([key, label, ph]) =>
      `<div class="field"><label class="field-label" for="mbx-${key}">${label}</label><input class="field-input" id="mbx-${key}" placeholder="${ph}"/></div>`).join('');
    return `<details class="cat-add" id="mbx-add"><summary>Add a mailbox</summary>
      <div class="field"><label class="field-label" for="mbx-label">Name</label><input class="field-input" id="mbx-label" placeholder="e.g. Travel"/></div>
      ${fields}
      <div class="field"><label class="field-label" for="mbx-smtp-pass">Password (an app password)</label><input class="field-input" id="mbx-smtp-pass" type="password" autocomplete="new-password"/></div>
      <div class="field"><label class="field-label" for="mbx-imap-pass">Reading password, if different</label><input class="field-input" id="mbx-imap-pass" type="password" autocomplete="new-password"/></div>
      <div id="mbx-add-error" style="display:none;color:var(--danger);font-size:.8rem;margin:6px 0"></div>
      <button type="button" class="btn btn-primary btn-sm" id="mbx-add-save">Add mailbox</button>
    </details>`;
  }

  function init() {
    const host = el('mailboxes-section');
    if (!host) return;
    if (!host.dataset.drawn) {
      host.insertAdjacentHTML('beforeend', `<div id="mailboxes-list" class="cat-list" data-cat-list>Loading...</div>${formHtml()}`);
      host.addEventListener('click', (e) => {
        const t = e.target.closest('button');
        if (!t) return;
        if (t.dataset.mbxTest) test(t.dataset.mbxTest);
        else if (t.dataset.mbxRename) startRename(t.dataset.mbxRename);
        else if (t.dataset.mbxRenameSave) saveRename(t.dataset.mbxRenameSave);
        else if (t.dataset.mbxRenameCancel) draw();
        else if (t.dataset.mbxRemove) remove(t.dataset.mbxRemove);
        else if (t.id === 'mbx-add-save') add();
      });
      host.addEventListener('keydown', (e) => {
        const id = e.target.dataset && e.target.dataset.mbxRenameInput;
        if (!id) return;
        if (e.key === 'Enter') { e.preventDefault(); saveRename(id); }
        else if (e.key === 'Escape') { e.preventDefault(); draw(); }
      });
      host.dataset.drawn = '1';
    }
    draw();
  }

  window.laxMailboxes = { init, refresh: draw };
})();
