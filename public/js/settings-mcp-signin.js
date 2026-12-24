// ── Settings: MCP Servers — signing in to a remote server (OAuth) ──
//
// Only from here, by the user: the server answers with the authorization
// address, the browser opens it, and the browser's return to a loopback
// listener finishes the sign-in (src/mcp-client/oauth-login.ts). When the
// listener could not start, or the browser's return page does not load, the
// user pastes that page's address instead.

const MCP_SIGNIN_POLL_MS = 2000;
const MCP_SIGNIN_WAIT_MS = 10 * 60 * 1000;
let mcpSignInWatch = null;
/** The server a Sign in click is starting for: a second click meanwhile (a double click) starts nothing. */
let mcpSignInStarting = null;
/** The panel on screen, a new object each time one opens: a reply that comes back to a different one is not the panel's to show. */
let mcpSignInPanel = null;

/**
 * Sign in (when the server asks for it), and Sign out whenever a sign-in is
 * kept, even one the server no longer takes, so its tokens can always be
 * removed from here; nothing for anything else.
 */
function mcpSignInButton(s) {
  if (s.kind !== 'remote' || s.disabled) return '';
  const signIn = s.authState === 'needs-sign-in'
    ? `<button class="btn" onclick="signInMcpServer('${esc(s.name)}')" style="padding:4px 8px;font-size:.7rem;color:var(--accent)">Sign in</button>`
    : '';
  const signOut = s.signInKept || s.authState === 'signed-in'
    ? `<button class="btn" onclick="signOutOfMcpServer('${esc(s.name)}')" style="padding:4px 8px;font-size:.7rem">Sign out</button>`
    : '';
  return signIn + signOut;
}

function closeMcpSignInPanel() {
  clearTimeout(mcpSignInWatch);
  mcpSignInPanel = null;
  document.getElementById('mcp-signin-modal')?.remove();
}

/** The host of the sign-in page (punycode for a non-ASCII name): the remote server chose that address, so the panel names it. */
function mcpSignInHost(authUrl) {
  try { return new URL(authUrl).host; } catch { return ''; }
}

/** The panel a sign-in waits in: where the user will sign in, the link to that page, where it stands, and the paste field. */
function showMcpSignInPanel(name, authUrl, mode) {
  closeMcpSignInPanel();
  const host = mcpSignInHost(authUrl);
  const paste = mode === 'paste'
    ? 'Local Agent X could not listen for your browser\'s return on this computer. After you approve, your browser shows a page that does not load: copy the whole address from its address bar and paste it below.'
    : 'Approve in the browser tab that opened. If its last page does not load, copy that page\'s whole address from the address bar and paste it below.';
  const html = `
    <div id="mcp-signin-modal" class="window-overlay" style="background:rgba(0,0,0,.45);display:flex;z-index:9999" onclick="if(event.target===this)closeMcpSignInPanel()">
      <div style="background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:12px;padding:24px;max-width:500px;width:90%">
        <div style="font-size:1.05rem;font-weight:600;margin-bottom:6px">Sign in to ${esc(name)}</div>
        <div style="font-size:.78rem;color:var(--muted);margin-bottom:12px">${esc(paste)}</div>
        <div id="mcp-signin-host" style="font-size:.8rem;margin-bottom:6px">You will sign in at <strong>${esc(host || 'an address that could not be read')}</strong></div>
        <a href="${esc(authUrl)}" target="_blank" rel="noopener" style="font-size:.8rem;color:var(--accent)">Open the sign-in page${mode === 'paste' ? '' : ' again'}</a>
        <div id="mcp-signin-state" style="font-size:.75rem;color:var(--muted);margin-top:12px">Waiting for you to approve…</div>
        <input id="mcp-signin-paste" class="field-input" placeholder="Paste the address here" autocomplete="off" style="width:100%;font-family:var(--mono);font-size:.75rem;margin-top:12px"/>
        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">
          <button class="action-btn secondary" onclick="closeMcpSignInPanel()">Close</button>
          <button id="mcp-signin-finish" class="action-btn primary" onclick="pasteMcpSignInAddress('${esc(name)}')">Finish with this address</button>
        </div>
      </div>
    </div>`;
  document.body.insertAdjacentHTML('beforeend', html);
  mcpSignInPanel = { pasting: false };
}

function setMcpSignInState(text, bad) {
  const el = document.getElementById('mcp-signin-state');
  if (!el) return;
  el.textContent = text;
  el.style.color = bad ? 'var(--danger)' : 'var(--muted)';
}

/** While a pasted address is being finished, Finish says so and cannot be pressed again. */
function setMcpSignInPasting(pasting) {
  mcpSignInPanel.pasting = pasting;
  const button = document.getElementById('mcp-signin-finish');
  button.disabled = pasting;
  button.textContent = pasting ? 'Finishing…' : 'Finish with this address';
}

async function signInMcpServer(name) {
  if (mcpSignInStarting === name) return;
  mcpSignInStarting = name;
  let started;
  try {
    started = await apiPost('/api/mcp/servers/sign-in', { name });
  } catch (e) {
    alert('Could not start the sign-in: ' + e.message);
    return;
  } finally {
    mcpSignInStarting = null;
  }
  if (!started || !started.authUrl) { alert((started && started.error) || 'Could not start the sign-in.'); return; }
  showMcpSignInPanel(name, started.authUrl, started.mode);
  // A real click on the panel's link reaches the system browser where this may be dropped.
  if (started.mode !== 'paste') { try { window.open(started.authUrl, '_blank', 'noopener'); } catch { /* the link opens it */ } }
  watchMcpSignIn(name);
}

/** Waits, while the panel just opened stays open, for its sign-in to finish, then shows the server connected. */
function watchMcpSignIn(name) {
  clearTimeout(mcpSignInWatch);
  const panel = mcpSignInPanel;
  const until = Date.now() + MCP_SIGNIN_WAIT_MS;
  const tick = async () => {
    let state = null;
    try { state = await apiJson('/api/mcp/servers/sign-in/status?name=' + encodeURIComponent(name)); } catch { /* try again next tick */ }
    if (mcpSignInPanel !== panel) { if (state && state.status === 'done') loadMcpServers(); return; }
    if (state && state.status === 'done') { closeMcpSignInPanel(); loadMcpServers(); return; }
    if (state && state.status === 'failed') { setMcpSignInState('The sign-in did not finish: ' + (state.error || 'no reason given'), true); return; }
    if (Date.now() > until) { setMcpSignInState('The sign-in timed out. Press Sign in again when you are ready.', true); return; }
    mcpSignInWatch = setTimeout(tick, MCP_SIGNIN_POLL_MS);
  };
  mcpSignInWatch = setTimeout(tick, MCP_SIGNIN_POLL_MS);
}

async function pasteMcpSignInAddress(name) {
  const panel = mcpSignInPanel;
  if (!panel || panel.pasting) return;
  const pasted = document.getElementById('mcp-signin-paste')?.value?.trim();
  if (!pasted) { setMcpSignInState('Paste the address first.', true); return; }
  setMcpSignInPasting(true);
  setMcpSignInState('Finishing the sign-in…');
  const unexplained = 'The sign-in could not be finished with that address.';
  let refusal = null;
  try {
    // A refusal is an ordinary reply here: apiPost does not throw on an HTTP error.
    const done = await apiPost('/api/mcp/servers/sign-in/paste', { name, url: pasted });
    if (!done || !done.ok) refusal = (done && done.error) || unexplained;
  } catch (e) {
    refusal = e.message || unexplained;
  }
  // The reply can take many seconds: by now the panel may be closed, or another sign-in's.
  const stillOpen = mcpSignInPanel === panel;
  if (!refusal) {
    if (stillOpen) closeMcpSignInPanel();
    loadMcpServers();
  } else if (stillOpen) {
    setMcpSignInPasting(false);
    setMcpSignInState(refusal, true);
  }
}

async function signOutOfMcpServer(name) {
  if (!confirm(`Sign out of "${name}"? Local Agent X forgets its tokens; its tools stop working until you sign in again.`)) return;
  try {
    const out = await apiPost('/api/mcp/servers/sign-out', { name });
    if (!out || !out.ok) alert('Failed to sign out: ' + ((out && out.error) || 'no reason given'));
  } catch (e) {
    alert('Failed to sign out: ' + e.message);
  }
  loadMcpServers();
}
