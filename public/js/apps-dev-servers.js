// Apps page: the app servers running now, each with a Stop.
//
// An app's dev server (its backend, or a framework app's dev server) starts
// when the app is first opened and keeps running until it is stopped on
// purpose: nothing stops it on a timer, since Local Agent X cannot see every
// use of it (a dashboard on its own port, scripts, scheduled runs). This list
// is where the user sees what is running and stops what they no longer need.
// A stopped backend stays stopped after a restart; opening the app starts it.
//
// apps.js calls refreshAppDevServers() each time it loads the apps (every few
// seconds while the page is open); the chat socket calls it when another tab
// stops one (settings_changed {devServers}, chat-ws-handler-misc.js).

async function refreshAppDevServers() {
  const box = document.getElementById('apps-dev-servers');
  if (!box) return;
  let servers = [];
  try {
    const r = await fetch(`${API}/api/dev-servers`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    if (r.ok) servers = await r.json();
  } catch { return; }
  if (!Array.isArray(servers) || servers.length === 0) { box.style.display = 'none'; box.innerHTML = ''; return; }
  const key = servers.map((s) => `${s.appId}:${s.port}:${s.startedAt}`).join('|');
  if (box.dataset.key === key && box.style.display !== 'none') return;
  box.dataset.key = key;
  box.style.display = '';
  box.innerHTML = `
    <h3 style="font-family:var(--mono);font-size:.75rem;color:var(--muted);letter-spacing:1px;margin-bottom:12px">RUNNING SERVERS</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px">
      ${servers.map((s) => `
      <div class="app-dev-server" style="display:flex;align-items:center;gap:10px;border:1px solid var(--border);border-radius:8px;padding:8px 12px;background:var(--bg)">
        <span style="width:8px;height:8px;border-radius:50%;background:var(--ok);flex:0 0 auto" aria-hidden="true"></span>
        <div style="flex:1;min-width:0">
          <div style="font-size:.8rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(appDevServerName(s.appId))}</div>
          <div style="font-family:var(--mono);font-size:.65rem;color:var(--muted)">${esc(s.kind)} · port ${Number(s.port)}${s.startedAt ? ' · started ' + timeAgo(s.startedAt) : ''}</div>
        </div>
        <button class="app-action-btn danger" onclick="stopAppDevServer('${esc(s.appId)}', this)" title="Stop this server. It stays stopped after Local Agent X restarts; opening the app starts it again.">Stop</button>
      </div>`).join('')}
    </div>`;
}

/** The app's name as its card shows it, else its id. */
function appDevServerName(appId) {
  const el = document.querySelector('#apps-grid .app-card-name[data-id="' + CSS.escape(appId) + '"]');
  return (el && el.textContent) || appId;
}

async function stopAppDevServer(appId, btn) {
  const name = appDevServerName(appId);
  if (!confirm(`Stop the server for "${name}"?\n\nAnything it is doing now stops. It stays stopped after Local Agent X restarts; opening the app starts it again.`)) return;
  if (btn) { btn.disabled = true; btn.textContent = 'Stopping…'; }
  try {
    const r = await fetch(`${API}/api/apps/${encodeURIComponent(appId)}/stop-backend`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    const box = document.getElementById('apps-dev-servers');
    if (box) box.dataset.key = '';   // the next refresh redraws from the server's list
    if (r.ok) {
      // Stopped. Its process can take a moment to exit, and a list read in
      // that moment would still show it, so the row goes now.
      const row = btn && btn.closest('.app-dev-server');
      if (row) row.remove();
      if (box && !box.querySelector('.app-dev-server')) { box.style.display = 'none'; box.innerHTML = ''; }
      return;
    }
    const body = await r.json().catch(() => ({}));
    alert(`Could not stop the server for "${name}": ${body.error || r.status}`);
  } catch (e) {
    alert(`Could not stop the server for "${name}": ${e.message}`);
  }
  await refreshAppDevServers();
}

window.refreshAppDevServers = refreshAppDevServers;
window.stopAppDevServer = stopAppDevServer;
