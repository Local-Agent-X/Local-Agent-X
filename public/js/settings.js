// ── Settings Panel ──
async function settingsCheckUpdate() {
  const status = document.getElementById('settings-update-status');
  if (!status) return;
  status.style.color = 'var(--muted)';
  status.textContent = 'Checking...';
  try { await laxCheckUpdates(true); } catch (e) {
    status.style.color = 'var(--error, red)';
    status.textContent = 'Could not check for updates.';
  }
}

function settingsOpenNativeInstaller() {
  const status = document.getElementById('settings-update-status');
  const rawUrl = window._laxSettingsNativeInstallerUrl;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unsupported installer URL');
    window.open(url.href, '_blank', 'noopener');
  } catch (e) {
    if (!status) return;
    status.style.color = 'var(--error, red)';
    status.textContent = 'Could not open the installer: ' + (e && e.message ? e.message : String(e));
  }
}

// Pull source, then fully relaunch: desktop dependency reconciliation only
// runs at Electron boot. A server-only restart would silently
// leave the user on stale deps when a pull bumps package-lock.json, or on
// a stale desktop wrapper when desktop/src changes. A full relaunch makes
// reconcile catch everything; server code under src/ runs via tsx and
// picks up automatically.
async function settingsApplyUpdate() {
  const status = document.getElementById('settings-update-status');
  if (!status) return;
  if (window._laxUpdateInFlight) return;
  if (!confirm(updateConfirmText(window._laxServerUpdate))) return;
  window._laxUpdateInFlight = true;
  status.style.color = 'var(--muted)';
  const stopProgress = watchUpdateProgress(status);
  try {
    const res = await apiFetch('/api/updates/apply', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      status.style.color = 'var(--error, red)';
      status.textContent = data.error || 'Update failed. See server log for details.';
      if (Array.isArray(data.dirty) && data.dirty.length) {
        status.textContent += ' (Local changes: ' + data.dirty.slice(0, 3).join(', ') + (data.dirty.length > 3 ? '…' : '') + ')';
      }
      return;
    }
    noteCodeUpdateInstalled();
    status.style.color = 'var(--accent)';
    const pulled = `Pulled <code>${esc(data.fromCommit)}</code> → <code>${esc(data.toCommit)}</code>.`;
    if (window.desktop && window.desktop.relaunchApp) {
      status.innerHTML = `${pulled} Relaunch to finish installing (runs <code>npm install</code> + build if needed). <button onclick="laxRelaunchToFinish()" style="margin-left:10px;padding:4px 12px;background:var(--accent);color:var(--bg);border:none;border-radius:4px;cursor:pointer;font-weight:600">Quit &amp; Relaunch</button>`;
    } else {
      status.innerHTML = `${pulled} <strong>Quit and relaunch the app to finish installing</strong> (it will run <code>npm install</code> and rebuild on next boot).`;
    }
  } catch (e) {
    status.style.color = 'var(--error, red)';
    status.textContent = 'Update failed: ' + (e && e.message ? e.message : String(e));
  } finally {
    stopProgress();
    window._laxUpdateInFlight = false;
  }
}

function init_settings() {
  loadSettings();
  loadSyncConfig();
  loadAiAccounts();
  checkServer('image');
  checkServer('video');
  checkVoiceCaps();
  loadToolsList();
  loadFileAccessMode();
  loadUploadsStats();
  // loadSelfModify removed — platform files always protected
  loadIntegrations();
  if (typeof loadLocalRuntimesEditor === 'function') loadLocalRuntimesEditor();
  if (typeof loadAndroidSdkStatus === 'function') loadAndroidSdkStatus();
  if (typeof loadMcpServers === 'function') loadMcpServers();
  if (typeof loadMcpServe === 'function') loadMcpServe();
  if (window.laxMailboxes) window.laxMailboxes.init();
  if (window.laxChannels) window.laxChannels.init();
  waCheckStatus();
  if (window.laxBotChannels) window.laxBotChannels.init();
}

/** The sign-in cards on AI & Models: each reads whether its account is connected. */
function loadAiAccounts() {
  document.querySelectorAll('.ai-account-said').forEach(said => { said.textContent = ''; });
  checkAnthropicAuth();
  checkSettingsAuth();
  checkXaiAuth();
}

/**
 * Disconnect on any of the cards. The server signs out (src/auth/sign-out.ts) and answers
 * with a sentence when something still holds a sign-in of the account; the card is read again
 * and shows that, and that a saved API key goes on answering.
 */
async function disconnectAiAccount({ name, path, button, said, read, also = '' }) {
  if (!confirm(`Disconnect ${name}? ${also}Once nothing connects it, chats, agents and scheduled jobs that use it won't run until you connect it again or choose another AI. Work that is already running on it, such as an app build, may finish first.`)) return;
  const btn = document.getElementById(button);
  const line = document.getElementById(said);
  if (btn) btn.disabled = true;
  line.textContent = '';
  const told = [];
  try {
    const reply = await apiPost(path, {});
    if (!reply?.ok) told.push(reply?.error || `${name} may still be connected: the server did not confirm it.`);
  } catch { told.push(`${name} may still be connected: the server did not answer.`); }
  const now = await read();
  if (btn) btn.disabled = false;
  if (now?.method === 'api_key') told.push(`${name} is still connected with the saved API key, billed per use.`);
  line.textContent = told.join(' ');
  if (typeof checkAuth === 'function') checkAuth();
  window.refreshProviderPicker?.();
}

function switchTab(id) {
  document.querySelectorAll('.tab-pane').forEach(el => el.classList.remove('active'));
  document.querySelectorAll('.tab-pill').forEach(el => el.classList.remove('active'));
  const pane = document.getElementById('stab-' + id); if (pane) pane.classList.add('active');
  // Highlight the pill: prefer the clicked element, else find it by data-tab so
  // programmatic switchTab() calls (e.g. from the command palette) still light up.
  const pill = (event?.target?.classList?.contains('tab-pill') ? event.target : null)
    || document.querySelector('.tab-pill[data-tab="' + id + '"]');
  if (pill) pill.classList.add('active');
  if (id === 'hq' && typeof hqLoad === 'function') hqLoad();
  if (id === 'ai') loadAiAccounts();
  if (id === 'ai' && typeof loadLocalRuntimesEditor === 'function') loadLocalRuntimesEditor();
  if (id === 'ai' && typeof loadAndroidSdkStatus === 'function') loadAndroidSdkStatus();
  if (id === 'image' && typeof refreshVoiceSetup === 'function') refreshVoiceSetup();
  if (id === 'image' && typeof loadUploadsStats === 'function') loadUploadsStats();
  if (id === 'usage' && typeof loadUsage === 'function') loadUsage();
  if (id === 'usage' && typeof loadUsageRuns === 'function') loadUsageRuns();
  if (id === 'secrets' && typeof loadSecrets === 'function') loadSecrets();
  if (id === 'protocols' && typeof protocolLoad === 'function') protocolLoad();
  if (id === 'appearance' && typeof refreshAppearanceUI === 'function') refreshAppearanceUI();
  if (id === 'mobile') ensureMobilePairFrame();
  if (id === 'memory' && window.MemoryBrain) window.MemoryBrain.ensure();
}

// ── Settings pop-out modal ──
// Settings is no longer a route/page — it's a centered overlay dialog opened
// from the sidebar gear, the command palette, or Ctrl+,. Pass an optional tab
// id to jump straight to a section (e.g. openSettings('secrets')).
function openSettings(tab) {
  const ov = document.getElementById('settings-modal-overlay');
  if (!ov) return;
  if (tab) switchTab(tab);
  ov.classList.add('visible'); // CSS handles the (cheap) enter transition
}
function closeSettings() {
  const ov = document.getElementById('settings-modal-overlay');
  if (ov) ov.classList.remove('visible');
}
window.openSettings = openSettings;
window.closeSettings = closeSettings;

// Reflect the saved Mode + Palette as the active states in the Appearance tab.
// Called by shared-theme.js after any change, on switchTab('appearance'), and
// once on load (defined here since it touches the settings DOM).
function refreshAppearanceUI() {
  const mode = localStorage.getItem('lax_theme') || 'dark';
  const palette = localStorage.getItem('lax_palette') || 'aurora';
  document.querySelectorAll('#mode-seg .seg-btn').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  // Only the palette cards: the themes that come with the app sit in the same grid (settings-skins.js).
  document.querySelectorAll('#theme-grid .theme-card[data-palette]').forEach(c => c.classList.toggle('active', c.dataset.palette === palette));
  const hero = document.getElementById('tog-hero');
  if (hero && window.laxSkin) hero.classList.toggle('on', window.laxSkin.graphicOn());
  const fx = document.getElementById('fx-select');
  if (fx && window.laxEffects) {
    if (fx.options.length <= 1) window.laxEffects.list().forEach(e => fx.add(new Option(e.label, e.id)));
    fx.value = window.laxEffects.choice();
  }
}
window.refreshAppearanceUI = refreshAppearanceUI;
document.addEventListener('DOMContentLoaded', refreshAppearanceUI);

// Line-icons for the settings nav rail. Monochrome (stroke:currentColor) so
// they inherit the row's muted/accent color and highlight on the active tab.
const SETTINGS_ICONS = {
  general:      '<circle cx="12" cy="8" r="3.5"/><path d="M5.5 20a6.5 6.5 0 0 1 13 0"/>',
  appearance:   '<path d="M12 3.5c3 3.2 5.5 6 5.5 9.2A5.5 5.5 0 0 1 6.5 12.7c0-3.2 2.5-6 5.5-9.2z"/>',
  ai:           '<rect x="6" y="6" width="12" height="12" rx="1.5"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 3v2M15 3v2M9 19v2M15 19v2M3 9h2M3 15h2M19 9h2M19 15h2"/>',
  usage:        '<path d="M4 20h16"/><path d="M7 20v-6M12 20v-11M17 20v-4"/>',
  memory:       '<ellipse cx="12" cy="6" rx="7" ry="3"/><path d="M5 6v12c0 1.7 3.1 3 7 3s7-1.3 7-3V6"/><path d="M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3"/>',
  image:        '<rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M4 16l4-4 4 4 3-3 5 5"/>',
  security:     '<path d="M12 3l7 3v5c0 4.4-3 7.5-7 9-4-1.5-7-4.6-7-9V6z"/>',
  secrets:      '<circle cx="8.5" cy="14.5" r="3.5"/><path d="M11 12l8-8M16.5 6.5l2 2M14.5 8.5l2 2"/>',
  protocols:    '<rect x="6" y="4" width="12" height="16" rx="2"/><path d="M9 9h6M9 12.5h6M9 16h4"/>',
  whatsapp:     '<path d="M5 5h14v9H9l-4 4z"/>',
  mobile:       '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M10.5 18h3"/>',
  integrations: '<path d="M14.7 6.3a3.5 3.5 0 0 0-4.6 4.6l-5.8 5.8 2.5 2.5 5.8-5.8a3.5 3.5 0 0 0 4.6-4.6l-2.4 2.4-2-2z"/>',
  sync:         '<path d="M19 8a7 7 0 0 0-12-3L4 8M5 16a7 7 0 0 0 12 3l3-3"/><path d="M4 4v4h4M20 20v-4h-4"/>',
  brands:       '<path d="M3.5 12.5V4.5a1 1 0 0 1 1-1h8l8 8a1.4 1.4 0 0 1 0 2l-7 7a1.4 1.4 0 0 1-2 0z"/><circle cx="8.5" cy="8.5" r="1.5"/>',
  hq:           '<path d="M4 21h16"/><path d="M6 21V5a1 1 0 0 1 1-1h7a1 1 0 0 1 1 1v16"/><path d="M15 10h3a1 1 0 0 1 1 1v10"/><path d="M9 8h3M9 11.5h3M9 15h3"/>'
};
function injectSettingsIcons() {
  document.querySelectorAll('.settings-nav .tab-pill[data-tab]').forEach(btn => {
    const paths = SETTINGS_ICONS[btn.dataset.tab];
    if (!paths || btn.querySelector('svg')) return;
    const label = btn.textContent.trim();
    btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" ' +
      'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg><span>' + label + '</span>';
  });
}
document.addEventListener('DOMContentLoaded', injectSettingsIcons);

// Embed the pairing page (account.html — device-code login + QR) inside the
// Mobile App settings tab. Lazy: only built on first open, so its status polling
// doesn't run while the tab is unseen. Same-origin, so the token is passed via
// the iframe URL and account.html drives /api/account itself — no logic dupe.
function ensureMobilePairFrame() {
  const wrap = document.getElementById('mobile-pair-wrap');
  if (!wrap || wrap.querySelector('iframe')) return;
  const tok = new URLSearchParams(location.search).get('token') || localStorage.getItem('lax_token') || '';
  const src = '/account.html?token=' + encodeURIComponent(tok);
  const frame = document.createElement('iframe');
  frame.src = src;
  frame.title = 'Phone pairing';
  frame.style.cssText = 'width:100%;height:520px;border:0;display:block';
  wrap.appendChild(frame);
  const link = document.getElementById('mobile-pair-open');
  if (link) link.onclick = (e) => { e.preventDefault(); window.open(src, '_blank', 'noopener'); };
}

function toggleSwitch(el) { el.classList.toggle('on'); }

async function checkSettingsAuth() {
  try {
    const d = await apiJson('/api/auth/status');
    const el = document.getElementById('auth-status');
    const loginBtn = document.getElementById('btn-login');
    const discBtn = document.getElementById('btn-disconnect');
    const cliEl = document.getElementById('codex-cli-status');
    const cliBtn = document.getElementById('btn-install-codex-cli');
    const cliLoginBtn = document.getElementById('btn-codex-cli-login');
    if (!el) return;
    if (d.authenticated) {
      el.className = 'status-badge ok'; el.innerHTML = '<span class="status-dot"></span> Connected — ' + (d.method === 'oauth' ? 'ChatGPT account' : 'API key, billed per use');
      if (loginBtn) loginBtn.style.display = 'none';
      if (discBtn) discBtn.style.display = '';
    } else {
      el.className = 'status-badge err'; el.innerHTML = '<span class="status-dot"></span> ' + (d.signInAgain ? 'Sign in again to use it' : 'Not connected');
      if (loginBtn) { loginBtn.style.display = ''; loginBtn.textContent = d.signInAgain ? 'Sign in again' : 'Sign in with ChatGPT'; }
      if (discBtn) discBtn.style.display = 'none';
    }
    // CLI installation and persistent CLI-native sign-in are separate from
    // LAX OAuth. A build uses an existing CLI store unchanged; only when that
    // store is absent can it create a temporary credential mirror.
    if (cliEl) {
      if (!d.cliInstalled) {
        cliEl.className = 'status-badge err';
        cliEl.innerHTML = '<span class="status-dot"></span> Codex CLI not found — install it for reliable app building via Codex (otherwise falls back to Claude CLI)';
        if (cliBtn) cliBtn.style.display = '';
        if (cliLoginBtn) cliLoginBtn.style.display = 'none';
      } else if (d.cliAuthenticated === false) {
        cliEl.className = 'status-badge warn';
        cliEl.innerHTML = '<span class="status-dot"></span> Codex CLI installed without a persistent CLI sign-in. Sign in below to create its CLI-native store; otherwise app builds may create and remove a temporary plaintext mirror.';
        if (cliBtn) cliBtn.style.display = 'none';
        if (cliLoginBtn) cliLoginBtn.style.display = '';
      } else {
        cliEl.className = 'status-badge ok';
        cliEl.innerHTML = '<span class="status-dot"></span> Codex CLI installed and signed in — app builder will use subprocess for reliable large file writes';
        if (cliBtn) cliBtn.style.display = 'none';
        if (cliLoginBtn) cliLoginBtn.style.display = 'none';
      }
    }
    return d;
  } catch {}
}

async function installCodexCli() {
  const btn = document.getElementById('btn-install-codex-cli');
  const cliEl = document.getElementById('codex-cli-status');
  if (btn) { btn.disabled = true; btn.textContent = 'Installing...'; }
  if (cliEl) { cliEl.className = 'status-badge warn'; cliEl.innerHTML = '<span class="status-dot"></span> Installing Codex CLI via npm... this may take a minute'; }
  try {
    const d = await apiPost('/api/auth/openai/install-cli', {});
    if (d.ok) {
      if (cliEl) { cliEl.className = 'status-badge ok'; cliEl.innerHTML = '<span class="status-dot"></span> Codex CLI installed — ' + (d.version || 'ready'); }
      if (btn) btn.style.display = 'none';
    } else {
      throw new Error(d.error || 'Unknown error');
    }
  } catch (e) {
    if (cliEl) { cliEl.className = 'status-badge err'; cliEl.innerHTML = '<span class="status-dot"></span> Install failed: ' + esc(e.message); }
    if (btn) { btn.disabled = false; btn.textContent = 'Retry Install'; }
  }
}

// Codex CLI login flow — mirror of the Anthropic Sign-in-via-Claude-CLI
// flow in settings-anthropic.js. Spawns `codex login` server-side,
// captures the OAuth URL, opens it in a new tab, then polls
// /api/auth/status until `cliAuthenticated` flips true. Acts as the
// persistent CLI-native path. LAX OAuth remains a separate encrypted store;
// build_app can bridge it into a temporary CLI credential only when no
// CLI-native store already exists.
let _codexCliLoginPoll = null;
async function doCodexCliLogin() {
  const btn = document.getElementById('btn-codex-cli-login');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ Starting...'; }
  try {
    const d = await apiPost('/api/auth/openai/cli-login', {});
    if (!d.authUrl) throw new Error(d.error || 'No auth URL returned');
    window.open(d.authUrl, '_blank');
    if (btn) btn.textContent = '⏳ Complete sign-in in browser tab...';
    if (_codexCliLoginPoll) clearInterval(_codexCliLoginPoll);
    let attempts = 0;
    _codexCliLoginPoll = setInterval(async () => {
      attempts++;
      try {
        const r = await apiFetch('/api/auth/status');
        const s = await r.json();
        if (s.cliAuthenticated) {
          clearInterval(_codexCliLoginPoll); _codexCliLoginPoll = null;
          if (btn) { btn.textContent = '✓ Signed in'; btn.disabled = true; }
          checkSettingsAuth();
        }
      } catch {}
      if (attempts > 150) { // ~5 min @ 2s
        clearInterval(_codexCliLoginPoll); _codexCliLoginPoll = null;
        if (btn) { btn.textContent = '⏱ Timed out — try again'; btn.disabled = false; }
        try { await apiPost('/api/auth/openai/cli-login-cancel', {}); } catch {}
      }
    }, 2000);
  } catch (e) {
    if (btn) { btn.textContent = '✗ Failed — retry'; btn.disabled = false; }
    console.error('Codex CLI login failed:', e);
  }
}

async function doLogin() {
  try {
    const d = await apiPost('/api/auth/login', {});
    if (d.authUrl) window.open(d.authUrl, '_blank');
    if (d.authUrl && agentIsOnAnotherComputer()) {
      askForSignInAddress(document.getElementById('openai-sign-in-paste'), d.authUrl, () => { checkSettingsAuth(); checkAuth(); });
    }
    // Poll auth status until OAuth completes in the browser tab. When
    // detected, refresh BOTH the settings UI (checkSettingsAuth) AND the
    // global sidebar indicator (checkAuth) — without the second call,
    // bottom-left stays "not connected" after OAuth lands and the user
    // has to reload the window to see the green dot. ~5min max.
    let attempts = 0;
    const poll = setInterval(async () => {
      attempts++;
      try {
        const r = await apiFetch('/api/auth/status');
        const s = await r.json();
        if (s.authenticated) {
          clearInterval(poll);
          checkSettingsAuth();
          if (typeof checkAuth === 'function') checkAuth();
          return;
        }
      } catch {}
      if (attempts > 150) clearInterval(poll); // ~5min @ 2s
    }, 2000);
  } catch (e) { console.error('Login failed:', e); }
}

function doDisconnect() {
  return disconnectAiAccount({ name: 'ChatGPT', path: '/api/auth/logout', button: 'btn-disconnect', said: 'openai-disconnect-said', read: checkSettingsAuth });
}


// Settings split into focused modules:
//   settings-anthropic.js
//   settings-providers.js
//   settings-voice-tier4.js
//   settings-embedding.js
//   settings-conversation-ingest.js
//   settings-tts.js
//   settings-agent-sync.js
//   settings-file-access.js
//   settings-search.js
//   settings-integrations.js
//   settings-import-export.js
//   settings-voice-engines.js

// ── Auto-init ──
// Call init_settings when the script loads (fixes integrations not loading)
if (document.getElementById('integrations-list')) {
  init_settings();
}

// Show onboarding on first run
shouldShowOnboarding().then(show => {
  if (show) setTimeout(showOnboarding, 500);
});
