// ── Apps Gallery ──
// Enterprise app management UI with status indicators, permissions, and inline controls

// Provider + model data comes from provider-registry.js, the renderer's one
// reader of /api/providers/registry. Server is the single source of truth
// (src/providers/registry.ts); adding a provider there shows up here without a
// UI edit. These two stay as this page's view of it — nothing outside apps.js
// reads them (apps-ide.js used to, and no longer needs to).
let APPS_PROVIDERS = [];
let APPS_MODELS = {};
// The provider and model the server last said, or agreed, are saved.
let _appsSavedModel = {};

// Asks the server for a change; the answer is appsChangeMade's.
function requestAppsChange(failed, method, path, body) {
  const headers = { Authorization: `Bearer ${AUTH_TOKEN}` };
  if (body) headers['Content-Type'] = 'application/json';
  return appsChangeMade(failed, fetch(`${API}${path}`, { method, headers, body: body && JSON.stringify(body) }));
}

// Waits for the request that asks for a change. True only when the server made
// it; otherwise the user has been told why, and the caller must draw nothing as
// if it had worked.
async function appsChangeMade(failed, request) {
  try {
    const r = await request;
    if (r.ok) return true;
    const data = await r.json().catch(() => ({}));
    alert(failed + ': ' + (data.error || r.status));
  } catch (e) { alert(failed + ': ' + e.message); }
  return false;
}

async function init_apps() {
  initAppsModelSelector();
  await loadApps();
  await loadCustomPages();
  // Re-enter the IDE if the user was inside it when the renderer reloaded.
  if (typeof ideRestoreSession === 'function') ideRestoreSession();
}

async function initAppsModelSelector() {
  const provSel = document.getElementById('apps-provider-select');
  const modelSel = document.getElementById('apps-model-select');
  if (!provSel || !modelSel) return;

  try {
    const reg = await laxProviderRegistry();
    APPS_PROVIDERS = laxProviderOptions(reg);
    APPS_MODELS = laxProviderModels(reg);
  } catch { /* fall back to whatever stale data we have */ }

  // Populate providers
  provSel.innerHTML = APPS_PROVIDERS.map(p => `<option value="${p.value}">${p.label}</option>`).join('');

  await showSavedAppsModel();
}

// Show the provider and model the server has saved; when it cannot be asked,
// the last ones known to be.
async function showSavedAppsModel() {
  const provSel = document.getElementById('apps-provider-select');
  try {
    const r = await apiFetch('/api/settings');
    if (r.ok) _appsSavedModel = await r.json();
  } catch { /* the last known ones stand */ }
  const { provider, model } = _appsSavedModel;
  if (provider) provSel.value = provider;
  populateAppsModels(provider || provSel.value, model);
}

async function saveAppsModel(provider, model) {
  const saved = await appsChangeMade('Could not change the model', apiFetch('/api/settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, model }),
  }));
  if (saved) _appsSavedModel = { provider, model };
  else await showSavedAppsModel();
  return saved;
}

function populateAppsModels(provider, currentModel) {
  const modelSel = document.getElementById('apps-model-select');
  if (!modelSel) return;
  const models = APPS_MODELS[provider] || [];
  if (models.length) {
    modelSel.innerHTML = models.map(m => `<option value="${m}">${m}</option>`).join('');
    modelSel.style.display = '';
    if (currentModel && models.includes(currentModel)) modelSel.value = currentModel;
  } else {
    modelSel.innerHTML = '<option value="">default</option>';
    modelSel.style.display = provider === 'local' ? 'none' : '';
  }
}

async function onAppsProviderChange(provider) {
  populateAppsModels(provider);
  // Save to server
  const model = document.getElementById('apps-model-select')?.value || '';
  if (!await saveAppsModel(provider, model)) return;
  // Sync settings page dropdowns if they exist
  const cfgProv = document.getElementById('cfg-provider');
  if (cfgProv) { cfgProv.value = provider; if (typeof onProviderChange === 'function') onProviderChange(provider); }
}

async function onAppsModelChange(model) {
  const provider = document.getElementById('apps-provider-select')?.value;
  if (!await saveAppsModel(provider, model)) return;
  // Sync settings page model if it exists
  const cfgModel = document.getElementById('cfg-model');
  if (cfgModel) cfgModel.value = model;
}

// Cache-key for the last-rendered apps list. Only re-render when data
// actually changed — otherwise the 5-second poll wipes and rebuilds the
// entire grid (including re-triggering the stagger-in animation), causing
// visible flicker every poll interval.
let _appsRenderKey = "";

async function loadApps() {
  const grid = document.getElementById('apps-grid');
  const empty = document.getElementById('apps-empty');
  if (!grid) return;

  try {
    const r = await fetch(`${API}/api/apps`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const apps = await r.json();

    if (!Array.isArray(apps) || apps.length === 0) {
      if (_appsRenderKey !== '__empty__') {
        grid.innerHTML = '';
        _appsRenderKey = '__empty__';
      }
      if (empty) empty.style.display = '';
      if (typeof applyAppsSearchFilter === 'function') applyAppsSearchFilter();
      return;
    }

    // Skip rebuild if nothing changed (what the card's controls depend on, and its version)
    const nextKey = apps.map(a => `${a.id}:${a.version || 0}:${a.status || 'active'}:${a.updatedAt || 0}:${a.hasBackend ? 1 : 0}:${a.source || ''}`).join('|');
    if (nextKey === _appsRenderKey) { if (empty) empty.style.display = 'none'; return; }
    _appsRenderKey = nextKey;

    if (empty) empty.style.display = 'none';
    grid.style.display = 'grid';
    // The card carries the app's id, name and address as data, and each handler
    // reads them back. Never put a value in a handler's text: the parser decodes
    // esc()'s &#39; to a quote before the handler runs, and the name is agent-written.
    grid.innerHTML = apps.map(a => {
      const statusClass = a.status !== 'active' ? ` app-card-${esc(a.status)}` : '';
      const statusBadge = a.status !== 'active'
        ? `<span class="app-card-status app-card-status-${esc(a.status)}">${esc(a.status)}</span>`
        : '';
      // The server can suspend only an app in its registry; `source` is where it found this one.
      const canSuspend = !a.source || a.source === 'registry';
      const visibilityIcon = a.visibility === 'private' ? '&#128274;' : a.visibility === 'public' ? '&#127760;' : '&#128101;';

      return `
      <div class="app-card${statusClass}" data-search="${esc(((a.name || '') + ' ' + (a.description || '')).toLowerCase())}" data-app-id="${esc(a.id)}" data-app-name="${esc(a.name)}" data-app-url="${esc(a.url || '/apps/' + a.id)}" onclick="openApp(this.dataset.appUrl)">
        <div class="app-card-header">
          <span class="app-card-name" data-id="${esc(a.id)}" onclick="event.stopPropagation(); renameApp(this)" title="Click to rename">${esc(a.name)}</span>
          <div style="display:flex;gap:6px;align-items:center">
            ${statusBadge}
            <span class="app-card-layout">${esc(a.layout)}</span>
          </div>
        </div>
        <div class="app-card-desc">${esc(a.description || 'No description')}</div>
        <div class="app-card-footer">
          <span>${a.components} component${a.components !== 1 ? 's' : ''} &middot; v${a.version || 1}</span>
          <span title="${esc(a.visibility || 'team')}">${visibilityIcon} ${timeAgo(a.updatedAt)}</span>
        </div>
        <div class="app-card-actions" onclick="event.stopPropagation()">
          <button class="app-action-btn" onclick="const d=this.closest('.app-card').dataset;openApp(d.appUrl)" title="Open in new tab">Open</button>
          <button class="app-action-btn edit" onclick="const d=this.closest('.app-card').dataset;openAppCodeSession(d.appId,d.appName)" title="Edit in a code session">Edit</button>
          <button class="app-action-btn" onclick="const d=this.closest('.app-card').dataset;exportApp(d.appId,d.appName)" title="Export as standalone HTML">Export</button>
          ${canSuspend && a.status === 'active'
            ? `<button class="app-action-btn" onclick="const d=this.closest('.app-card').dataset;suspendApp(d.appId,d.appName)" title="Suspend app">Suspend</button>`
            : canSuspend && a.status === 'suspended'
              ? `<button class="app-action-btn" onclick="const d=this.closest('.app-card').dataset;activateApp(d.appId)" title="Reactivate app">Activate</button>`
              : ''}
          ${a.hasBackend
            ? `<button class="app-action-btn" onclick="const d=this.closest('.app-card').dataset;restartBackend(d.appId,d.appName,this)" title="Restart this app's backend dev server (after backend code changes)">Restart backend</button>`
            : ''}
          <button class="app-action-btn danger" onclick="const d=this.closest('.app-card').dataset;deleteApp(d.appId,d.appName)" title="Delete">Delete</button>
        </div>
      </div>`;
    }).join('');
    // Stagger-animate app cards in
    if (typeof Spring !== 'undefined') {
      Spring.staggerIn(Array.from(grid.querySelectorAll('.app-card')), { delay: 40, preset: 'stiff' });
    }
    // Re-apply the search filter — the rebuild above wiped display state.
    if (typeof applyAppsSearchFilter === 'function') applyAppsSearchFilter();
    // Which of these apps may talk to the user's agents (apps-chat-grants.js).
    if (typeof decorateAppChatGrants === 'function') decorateAppChatGrants();
  } catch (e) {
    grid.innerHTML = '<p style="color:var(--muted)">Failed to load apps</p>';
    _appsRenderKey = ''; // the grid no longer shows a list: the next good load must draw
  } finally {
    // The servers running now, each with a Stop (apps-dev-servers.js); after
    // the cards, whose names it shows.
    if (typeof refreshAppDevServers === 'function') refreshAppDevServers();
  }
}

async function loadCustomPages() {
  const section = document.getElementById('custom-pages-section');
  const list = document.getElementById('custom-pages-list');
  if (!section || !list) return;

  try {
    const r = await fetch(`${API}/api/custom-pages`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const pages = await r.json();

    if (!Array.isArray(pages) || pages.length === 0) {
      section.style.display = 'none';
      return;
    }

    section.style.display = '';
    list.innerHTML = pages.map(p => `
      <div class="app-card small" data-search="${esc(((p.title || '') + ' ' + (p.name || '')).toLowerCase())}" data-page="${esc(p.name)}" onclick="window.open('/'+this.dataset.page+'.html','_blank')">
        <div class="app-card-name">${esc(p.title || p.name)}</div>
        <div class="app-card-footer">
          <span>/${esc(p.name)}.html</span>
          <button class="app-action-btn danger" onclick="event.stopPropagation();deleteCustomPage(this.closest('.app-card').dataset.page)" title="Delete">X</button>
        </div>
      </div>
    `).join('');
    if (typeof applyAppsSearchFilter === 'function') applyAppsSearchFilter();
  } catch {
    section.style.display = 'none';
  }
}

function openApp(urlOrId) {
  // Accept full URL or just an ID
  const target = urlOrId.startsWith('http') || urlOrId.startsWith('/') ? urlOrId : '/apps/' + urlOrId;
  // The app is agent-built; with an opener it could navigate this window.
  window.open(target, '_blank', 'noopener');
}

async function deleteApp(id, name) {
  if (!confirm('Delete app "' + name + '"? This removes all state, events, and audit logs.')) return;
  if (!await requestAppsChange('Delete failed', 'DELETE', `/api/apps/${id}`)) return;
  // Remove just this card instead of rebuilding the whole grid. The old
  // loadApps() rebuilt grid.innerHTML and re-ran the stagger animation on
  // every card, which read as a full page refresh on each delete.
  const nameEl = document.querySelector('.app-card-name[data-id="' + CSS.escape(id) + '"]');
  const card = nameEl ? nameEl.closest('.app-card') : null;
  if (!card) { loadApps(); return; }
  // Keep _appsRenderKey in sync with the post-delete server state so the 5s
  // poll sees no diff and doesn't rebuild (+re-stagger) the grid right after.
  _appsRenderKey = _appsRenderKey.split('|').filter(seg => !seg.startsWith(id + ':')).join('|');
  card.style.transition = 'opacity .18s ease, transform .18s ease';
  card.style.opacity = '0';
  card.style.transform = 'scale(.96)';
  setTimeout(() => {
    const grid = card.parentElement;
    card.remove();
    if (grid && grid.querySelectorAll('.app-card').length === 0) {
      const empty = document.getElementById('apps-empty');
      if (empty) empty.style.display = '';
      _appsRenderKey = '__empty__';
    }
    if (typeof applyAppsSearchFilter === 'function') applyAppsSearchFilter();
  }, 180);
}

// restartBackend(id, name, btn) lives in apps-ide.js (backend/dev-server logic),
// callable from this file's app-card onclick since both load as global scripts.

// Click-to-edit on app name. Swaps the span for an input; Enter commits,
// Escape cancels. On commit, POSTs /api/apps/<id>/rename which moves the
// workspace folder AND updates any sidebar pin URLs that referenced it.
function renameApp(el) {
  if (el._editing) return;
  el._editing = true;
  const id = el.getAttribute('data-id');
  const originalName = el.textContent;
  const input = document.createElement('input');
  input.type = 'text';
  input.value = originalName;
  input.className = 'app-card-name-input';
  input.style.cssText = 'font:inherit;color:inherit;background:var(--bg);border:1px solid var(--accent);border-radius:4px;padding:2px 6px;width:90%;outline:none';
  el.replaceWith(input);
  input.focus();
  input.select();

  const commit = async () => {
    const newName = input.value.trim();
    if (!newName || newName === originalName) { cancel(); return; }
    if (!await requestAppsChange('Rename failed', 'POST', `/api/apps/${id}/rename`, { name: newName })) { cancel(); return; }
    _appsRenderKey = ''; // force re-render
    loadApps();
  };
  const cancel = () => {
    const span = document.createElement('span');
    span.className = 'app-card-name';
    span.setAttribute('data-id', id);
    span.setAttribute('title', 'Click to rename');
    span.textContent = originalName;
    span.onclick = (e) => { e.stopPropagation(); renameApp(span); };
    input.replaceWith(span);
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  });
  input.addEventListener('blur', cancel);
}

async function suspendApp(id, name) {
  if (!confirm('Suspend app "' + name + '"? Agents will lose access until reactivated.')) return;
  if (await requestAppsChange('Suspend failed', 'PATCH', `/api/apps/${id}`, { status: 'suspended' })) loadApps();
}

async function activateApp(id) {
  if (await requestAppsChange('Activate failed', 'PATCH', `/api/apps/${id}`, { status: 'active' })) loadApps();
}

async function deleteCustomPage(name) {
  if (!confirm('Delete page "' + name + '"?')) return;
  if (await requestAppsChange('Delete failed', 'DELETE', `/api/custom-pages/${name}`)) loadCustomPages();
}

async function exportApp(id, name) {
  try {
    // The rendered HTML, from the app's own origin that serves it (it lets this UI read it)
    await laxAgentReady;
    const origin = await laxAppOrigin(id);
    if (!origin) throw new Error('Failed to fetch app');
    const r = await fetch(`${origin}/apps/${id}`);
    if (!r.ok) throw new Error('Failed to fetch app');
    let html = await r.text();

    // Make it standalone: no live connection, and no capability for the live app's state
    html = html.replace(/var API = [^;]+;/, 'var API = ""; // Exported - no live connection');
    html = html.replace(/var AUTH = [^;]+;/, 'var AUTH = "";');
    html = html.replace(/<script>window\.__LAX_CONNECTOR_TOKEN__=[^<]*<\/script>/g, '');
    html = html.replace(/<script data-lax-app-chat>[\s\S]*?<\/script>/g, '');

    // Download as HTML file
    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = (name || id) + '.html';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('Export failed: ' + e.message);
  }
}

// sendAppsChatMessage() + sendAppsChatQuick(), the "build an app" entry points,
// live in apps-build-entry.js.

function promptCreateApp() {
  const input = document.getElementById('apps-chat-input');
  if (input) { input.focus(); return; }
  navigate('chat');
  const chatInput = document.getElementById('msg-input');
  if (chatInput) {
    chatInput.value = 'Create an app for me: ';
    chatInput.focus();
  }
}

// LAST of three global esc() declarations in app.html (also shared-escape.js,
// protocols.js) — a classic-script function declaration overwrites the binding,
// so THIS body runs for every esc() call in every page module. It must be the
// strongest of the three, not the weakest: ~40 call sites across 16 files sit in
// attribute position (title=, alt=, value=, data-*) where escaping only & < >
// leaves the value quote-injectable. Quotes now match shared-escape.js; text
// position is unchanged (&quot;/&#39; parse back to " and '). Perma-fix is
// deleting two of the three so shared-escape.js owns it — its own change.
function esc(s) {
  const d = document.createElement('div');
  d.textContent = s || '';
  return d.innerHTML.replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function timeAgo(ts) {
  if (!ts) return '';
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + 'm ago';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h ago';
  const days = Math.floor(hours / 24);
  return days + 'd ago';
}

// ── Auto-refresh apps gallery ──
let _appsLastCheck = 0;
function pollAppChanges() {
  const page = document.getElementById('page-apps');
  if (!page || !page.classList.contains('active')) return;
  const now = Date.now();
  if (now - _appsLastCheck < 5000) return;
  _appsLastCheck = now;
  loadApps();
  loadCustomPages();
}

setInterval(pollAppChanges, 5000);

window.init_apps = init_apps;
window.onAppsProviderChange = onAppsProviderChange;
window.renameApp = renameApp;
window.onAppsModelChange = onAppsModelChange;
