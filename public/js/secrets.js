// ── Secrets Panel ──
let secrets = [];
let selectedSecret = null;

function init_secrets() { loadSecrets(); }

async function loadSecrets() {
  try {
    const result = await apiJson('/api/secrets');
    secrets = Array.isArray(result) ? result : [];
  } catch { secrets = []; }
  renderSecretsList();
}

function renderSecretsList() {
  document.getElementById('secret-count').textContent = secrets.length;
  const el = document.getElementById('secrets-list');
  if (!el) return;
  if (secrets.length === 0) {
    el.innerHTML = '<div class="drill-empty">No secrets stored yet. Hit <strong>+ New Secret</strong> to add one — reference them as <code style="color:var(--accent)">{{NAME}}</code> in agent tools.</div>';
    return;
  }
  el.innerHTML = secrets.map(s => `
    <div class="drill-card" data-secret-name="${esc(s.name)}" onclick="selectSecretItem(this.dataset.secretName)">
      <div class="drill-card-title"><span class="secret-dot"></span>${esc(s.name)}</div>
      ${s.service ? `<div class="drill-card-sub">${esc(s.service)}</div>` : '<div class="drill-card-sub" style="color:var(--muted);opacity:.5">no service</div>'}
    </div>
  `).join('');
}

function selectSecretItem(name) {
  selectedSecret = secrets.find(s => s.name === name) || null;
  if (!selectedSecret) { backToSecretsList(); return; }
  renderSecretDetail();
  showSecretsDetail();
}

function showSecretsDetail() {
  document.getElementById('secrets-list-view')?.classList.add('hidden');
  document.getElementById('secret-detail-view')?.classList.add('active');
}

function backToSecretsList() {
  selectedSecret = null;
  document.getElementById('secret-detail-view')?.classList.remove('active');
  document.getElementById('secrets-list-view')?.classList.remove('hidden');
}

function renderSecretDetail() {
  if (!selectedSecret) return;
  cancelSecretRename();
  document.getElementById('detail-name').textContent = selectedSecret.name;
  document.getElementById('detail-service').textContent = selectedSecret.service ? `Service: ${selectedSecret.service}` : '';
  document.getElementById('detail-usage').textContent = `{{${selectedSecret.name}}}`;
  const fmt = ts => new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  document.getElementById('detail-meta').innerHTML = `Added: ${fmt(selectedSecret.addedAt)}<br>Updated: ${fmt(selectedSecret.updatedAt)}`;
  document.getElementById('secret-url-input').value = selectedSecret.url || '';
  showSecretUrlStatus(selectedSecret.origin ? `Fills on ${selectedSecret.origin}` : 'No site yet. The first time the agent fills it into a website, you are asked once, and your yes ties it to that site.', false);
}

function showSecretUrlStatus(text, isError) {
  const el = document.getElementById('secret-url-status');
  el.textContent = text;
  el.style.color = isError ? 'var(--danger)' : 'var(--muted)';
}

// The login page binds a website password to its site (PATCH changes the
// metadata only; the value is never re-sent).
async function saveSecretUrl() {
  if (!selectedSecret) return;
  const url = document.getElementById('secret-url-input').value.trim();
  if (!url) { showSecretUrlStatus('Enter the address of the site\'s login page.', true); return; }
  const res = await apiFetch(`/api/secrets/${encodeURIComponent(selectedSecret.name)}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { showSecretUrlStatus(data.error || 'Could not save the login page.', true); return; }
  await loadSecrets();
  selectSecretItem(selectedSecret.name);
}

// 'create' (blank form) or 'update' (name locked to the selected secret). Both
// modes reuse the one modal + saveSecret() below.
let secretModalMode = 'create';

// New Secret: blank, editable name.
function openSecretModal() {
  const o = document.getElementById('secret-create-modal-overlay'); if (!o) return;
  secretModalMode = 'create';
  const nameEl = document.getElementById('new-secret-name');
  document.getElementById('secret-modal-title').textContent = 'New Secret';
  document.getElementById('secret-modal-submit').textContent = 'Add Secret';
  nameEl.value = '';
  nameEl.readOnly = false;
  document.getElementById('new-secret-service').value = '';
  document.getElementById('new-secret-value').value = '';
  o.classList.add('visible');
  setTimeout(() => nameEl.focus(), 50);
}

// Update Value: same modal, name pre-filled + locked (it identifies the secret),
// straight to the value field. Replaces the old prompt() — prompt() is a no-op
// in Electron's renderer (returns null), so "Update Value" silently did nothing.
function openSecretUpdateModal() {
  if (!selectedSecret) return;
  const o = document.getElementById('secret-create-modal-overlay'); if (!o) return;
  secretModalMode = 'update';
  const nameEl = document.getElementById('new-secret-name');
  document.getElementById('secret-modal-title').textContent = 'Update ' + selectedSecret.name;
  document.getElementById('secret-modal-submit').textContent = 'Update Value';
  nameEl.value = selectedSecret.name;
  nameEl.readOnly = true;
  document.getElementById('new-secret-service').value = selectedSecret.service || '';
  document.getElementById('new-secret-value').value = '';
  o.classList.add('visible');
  setTimeout(() => document.getElementById('new-secret-value')?.focus(), 50);
}

function closeSecretModal() { document.getElementById('secret-create-modal-overlay')?.classList.remove('visible'); }

// Shared create/update save. POST /api/secrets is an upsert (secretsStore.set),
// so the same call covers both; the name field is locked in update mode.
async function saveSecret() {
  const name = document.getElementById('new-secret-name').value.trim();
  const value = document.getElementById('new-secret-value').value.trim();
  const service = document.getElementById('new-secret-service').value.trim();
  if (!name || !value) { alert('Name and value are required.'); return; }
  await apiPost('/api/secrets', { name, value, service: service || undefined });
  document.getElementById('new-secret-name').value = '';
  document.getElementById('new-secret-value').value = '';
  document.getElementById('new-secret-service').value = '';
  closeSecretModal();
  await loadSecrets();
  selectSecretItem(name.toUpperCase().replace(/[^A-Z0-9_]/g, '_'));
}

// Back-compat alias: the create modal historically called addSecret().
function addSecret() { return saveSecret(); }

// Rename in place: the value and the sites it is approved for go with it
// (POST /api/secrets/<name>/rename). Inline, not prompt(): prompt() is a no-op
// in Electron's renderer.
function startSecretRename() {
  if (!selectedSecret) return;
  const input = document.getElementById('secret-rename-input');
  document.getElementById('secret-rename-row').style.display = 'flex';
  document.getElementById('secret-rename-error').textContent = '';
  input.value = selectedSecret.name;
  input.focus();
  input.select();
}

function cancelSecretRename() {
  document.getElementById('secret-rename-row').style.display = 'none';
  document.getElementById('secret-rename-error').textContent = '';
}

async function saveSecretRename() {
  if (!selectedSecret) return;
  const to = document.getElementById('secret-rename-input').value.trim();
  const error = document.getElementById('secret-rename-error');
  if (!to) return;
  const res = await apiFetch(`/api/secrets/${encodeURIComponent(selectedSecret.name)}/rename`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { error.textContent = data.error || 'Could not rename it.'; return; }
  cancelSecretRename();
  await loadSecrets();
  selectSecretItem(data.name);
}

async function deleteSecretItem() {
  if (!selectedSecret || !confirm(`Delete "${selectedSecret.name}"?`)) return;
  await apiFetch(`/api/secrets/${encodeURIComponent(selectedSecret.name)}`, { method: 'DELETE' });
  backToSecretsList();
  await loadSecrets();
}
