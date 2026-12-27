// ── Settings: Save / Load (server round-trip) ──
//
// saveSettings reads every \`lax_*\` localStorage key, posts to
// /api/settings, and refreshes the in-memory cache. loadSettings is the
// inverse — pulls from the server on page load and primes localStorage.
// Sits at the end of the providers section because it's the consumer of
// every other settings field on the page.

// The model to post for `provider`. What the name box says while it is showing,
// empty included, or what the list has selected. When the form holds neither:
// undefined (left out of the POST, so the server keeps its model) while the
// provider is still the saved one, else '' (the server's default for the new
// provider), because the saved model belongs to the provider being left. A
// hidden name box is never read: it can hold the previous provider's model. Nor
// is a list still filled for another provider (settings-ollama.js marks its own).
function readModelToPost(provider, savedProvider) {
  const list = document.getElementById('cfg-model-select');
  const listedFor = list?.options[list.selectedIndex]?.dataset.provider;
  const picked = listedFor && listedFor !== provider ? '' : list?.value;
  if (!list || list.style.display === 'none' || picked === '__custom__') return document.getElementById('cfg-model')?.value;
  return picked || (provider === savedProvider ? undefined : '');
}

async function saveSettings() {
  const cachedSettings = JSON.parse(localStorage.getItem('lax_settings') || '{}');
  const localOnly = document.getElementById('tp-toggle-local-only')?.classList.contains('on') === true;
  const provider = localOnly ? cachedSettings.provider : document.getElementById('cfg-provider')?.value;
  const model = localOnly ? cachedSettings.model : readModelToPost(provider, cachedSettings.provider);
  const portVal = document.getElementById('cfg-port')?.value;
  const s = {
    provider,
    model: model ?? cachedSettings.model,
    temperature: parseFloat(document.getElementById('cfg-temperature')?.value || '0.7'),
    port: portVal ? parseInt(portVal, 10) : undefined,
    sttEngine: document.getElementById('cfg-stt-engine')?.value,
    ttsEngine: document.getElementById('cfg-tts-engine')?.value,
    ttsVoice: document.getElementById('cfg-tts-voice')?.value,
    xttsVoice: document.getElementById('cfg-xtts-voice')?.value,
    voiceEngine: document.getElementById('cfg-voice-engine')?.value,
    sandbox: document.getElementById('cfg-sandbox')?.value,
  };
  // Save API key to encrypted secrets store (never plain settings.json)
  const apiKeyInput = document.getElementById('cfg-api-key');
  const apiKeyStatus = document.getElementById('api-key-status');
  if (apiKeyInput && apiKeyInput.value && PROVIDER_KEY_CONFIG[provider]) {
    try {
      await apiPost('/api/secrets', { name: PROVIDER_KEY_CONFIG[provider].secretName, value: apiKeyInput.value });
      localStorage.setItem('lax_apikey_' + provider, 'saved'); // flag only, not the actual key
      if (apiKeyStatus) { apiKeyStatus.className = 'status-badge ok'; apiKeyStatus.innerHTML = '<span class="status-dot"></span> Key saved securely'; }
    } catch (e) {
      if (apiKeyStatus) { apiKeyStatus.className = 'status-badge err'; apiKeyStatus.innerHTML = '<span class="status-dot"></span> Failed to save key'; }
    }
  }
  // Save provider + model to server (no API key in settings.json)
  const currentPort = location.port || '7007';
  const maxIter = parseInt(document.getElementById('cfg-maxiter')?.value || '160', 10);
  const maxSub = parseInt(document.getElementById('cfg-maxsubagents')?.value || '5', 10);
  const compactAt = parseInt(document.getElementById('cfg-compact-at')?.value || '90', 10);
  // A value the agent set that is not one of the choices reads as '' here; it
  // saves back as the default rather than failing the whole save.
  const compactAtTokensRead = parseInt(document.getElementById('cfg-compact-at-tokens')?.value ?? '400000', 10);
  const compactAtTokens = Number.isNaN(compactAtTokensRead) ? 400000 : compactAtTokensRead;
  const embProvider = document.getElementById('cfg-emb-provider')?.value || 'ollama';
  const embModel = document.getElementById('cfg-emb-model')?.value || '';
  const settingsPayload = { provider: s.provider, model, temperature: s.temperature, maxIterations: maxIter, maxSubAgents: maxSub, requestTimeLimitMinutes: readRequestTimeLimitMinutes(), compactAtPercent: Math.min(95, Math.max(50, compactAt || 90)), compactAtTokens, embeddingProvider: embProvider === 'none' ? undefined : embProvider, embeddingModel: embModel || undefined };
  if (s.port) settingsPayload.port = s.port;
  // Workspace save location. Like port, it persists to config.json and takes
  // effect on restart — the migration of existing files runs at next boot,
  // when the old app instance has released the folder.
  const wsEl = document.getElementById('cfg-workspace');
  const wsVal = wsEl?.value?.trim();
  if (wsVal) settingsPayload.workspace = wsVal;
  const customUrl = document.getElementById('cfg-custom-url');
  if (customUrl && customUrl.value) settingsPayload.customBaseUrl = customUrl.value;
  const wsPrev = wsEl?.dataset.loaded;
  let reply;
  try {
    reply = await postSettings(settingsPayload);
  } catch (e) {
    if (wsEl && wsPrev !== undefined) wsEl.value = wsPrev;
    alert('Failed to save. Your settings were not saved: ' + e.message);
    return;
  }
  // Only now: the cache is what the next SAVE takes for the saved provider and model.
  localStorage.setItem('lax_settings', JSON.stringify(s));
  // If port changed, tell user to restart the app
  if (s.port && String(s.port) !== String(currentPort)) {
    alert('Port changed to ' + s.port + '. Please quit and relaunch Local Agent X for this to take effect.');
  }
  // If workspace changed, tell user to restart — files migrate on next boot.
  if (wsVal && (wsVal !== wsPrev || reply.workspaceRefused)) {
    const problem = await settleWorkspace(reply, wsVal, wsPrev, wsEl);
    alert(problem
      ? 'Your other settings were saved. ' + problem
      : 'Workspace changed to ' + wsVal + '. Quit and relaunch Local Agent X — your existing files move to the new location on restart.');
  }
  // Also save sync config to server
  if (!localOnly) await saveSyncConfig();
  // A saved key/provider may have just added (or switched) a provider — refresh
  // the chat picker so it shows up without a page reload.
  window.refreshProviderPicker?.();
  const el = document.getElementById('save-status');
  if (el) { el.textContent = 'Saved'; setTimeout(() => el.textContent = '', 2000); }
}

// POST /api/settings; throws with the server's reason unless it says it saved
// (apiPost returns an error reply like any other).
async function postSettings(payload) {
  const reply = await apiPost('/api/settings', payload);
  if (reply?.error || !reply?.ok) throw new Error(reply?.error || 'the server did not confirm the save');
  return reply;
}

// The workspace the next start will use, as config.json has it.
async function readSavedWorkspace() {
  const settings = await (await apiFetch('/api/settings')).json();
  if (typeof settings?.workspace !== 'string') throw new Error(settings?.error || 'the server did not report it');
  return settings.workspace;
}

// After a save that carried a workspace: puts the folder the server will really
// use in the box and in dataset.loaded. Returns null when that is the typed one,
// else what to tell the user. The reply alone cannot say: the server drops a
// path that is a file or cannot be created without giving a reason.
async function settleWorkspace(reply, typed, prev, el) {
  const refused = reply.workspaceRefused;
  let saved;
  try {
    saved = await readSavedWorkspace();
  } catch (e) {
    if (prev !== undefined) el.value = prev;
    if (!refused) return 'Could not check whether the workspace changed to ' + typed + ' (' + e.message + '). Reload Settings to see the folder in use.';
    saved = prev;
  }
  if (refused && saved === typed) saved = prev;
  if (saved !== undefined) { el.value = saved; el.dataset.loaded = saved; }
  if (refused) return 'The workspace was not changed: ' + refused + '. Pick another folder.';
  if (saved === typed) return null;
  return 'The workspace was not changed: ' + typed + ' could not be used. It may be a file, or a folder that cannot be created. Pick another folder.';
}

// "Time limit per request": shown in hours, stored as requestTimeLimitMinutes
// (0 = no limit; bounds in src/types/lax-config.ts REQUEST_TIME_LIMIT_MAX_MINUTES).
function readRequestTimeLimitMinutes() {
  if (document.getElementById('cfg-request-time-limit-off')?.checked) return 0;
  const hours = parseFloat(document.getElementById('cfg-request-time-limit')?.value || '2');
  if (!Number.isFinite(hours) || hours <= 0) return 120;
  return Math.min(28800, Math.max(1, Math.round(hours * 60)));
}

function showRequestTimeLimit(minutes) {
  const m = typeof minutes === 'number' ? minutes : 120;
  const off = document.getElementById('cfg-request-time-limit-off');
  const input = document.getElementById('cfg-request-time-limit');
  if (off) off.checked = m === 0;
  if (input) { if (m > 0) input.value = String(Math.round((m / 60) * 100) / 100); input.disabled = m === 0; }
}

function onRequestTimeLimitOffChange() {
  const off = document.getElementById('cfg-request-time-limit-off');
  const input = document.getElementById('cfg-request-time-limit');
  if (input) input.disabled = !!off?.checked;
}

// Selects the saved provider. One this app does not have gets an entry of its own
// that says so: an empty list would post '' on the next SAVE, and the server would
// then run a provider the user never picked.
function selectSavedProvider(provider) {
  const list = document.getElementById('cfg-provider');
  if (!list || provider === undefined) return;
  if (provider && ![...list.options].some(o => o.value === provider)) {
    const gone = document.createElement('option');
    gone.value = provider;
    gone.textContent = provider + ' (not available)';
    gone.dataset.unavailable = '1';
    list.appendChild(gone);
  }
  list.value = provider;
}

async function loadSettings() {
  try {
    // Server is the source of truth — localStorage is just a cache
    let serverSettings = {};
    try { const r = await apiFetch('/api/settings'); serverSettings = await r.json(); } catch {}
    const local = JSON.parse(localStorage.getItem('lax_settings') || '{}');
    const s = { ...local, ...serverSettings };
    if (typeof applyLocalOnlyUi === 'function') applyLocalOnlyUi(s.localOnlyMode === true);
    // Sync localStorage with server (so they don't fight)
    localStorage.setItem('lax_settings', JSON.stringify(s));
    const set = (id, v) => { const el = document.getElementById(id); if (el && v !== undefined) el.value = v; };
    set('cfg-port', s.port);
    const portEl = document.getElementById('cfg-port');
    if (portEl && s.port !== undefined) portEl.dataset.loaded = String(s.port);
    // Show the REAL saved workspace (e.g. the relocated Documents path), and
    // stash it so a change can be detected for the confirm-restart prompt.
    set('cfg-workspace', s.workspace);
    const wsEl = document.getElementById('cfg-workspace');
    if (wsEl && s.workspace !== undefined) wsEl.dataset.loaded = s.workspace;
    // The native folder picker only works in the desktop app — hide it in a browser.
    const browseBtn = document.getElementById('cfg-workspace-browse');
    if (browseBtn && !window.desktop?.isDesktop) browseBtn.style.display = 'none';
    selectSavedProvider(s.localOnlyMode && s.provider !== 'custom' ? 'local' : s.provider); set('cfg-model', s.model); set('cfg-temperature', s.temperature);
    set('cfg-maxiter', s.maxIterations); set('cfg-maxsubagents', s.maxSubAgents);
    showRequestTimeLimit(s.requestTimeLimitMinutes);
    set('cfg-compact-at', s.compactAtPercent ?? 90);
    set('cfg-compact-at-tokens', String(s.compactAtTokens ?? 400000));
    // Store saved model and trigger provider change to populate dropdown
    const modelInput = document.getElementById('cfg-model');
    if (modelInput && s.model) modelInput.dataset.saved = s.model;
    if (s.provider) onProviderChange(s.provider, true);
    set('cfg-stt-engine', s.sttEngine);
    set('cfg-tts-engine', s.ttsEngine); set('cfg-tts-voice', s.ttsVoice); set('cfg-sandbox', s.sandbox);
    set('cfg-xtts-voice', s.xttsVoice);
    set('cfg-voice-engine', s.voiceEngine || 'tier4');
    if (typeof refreshVoiceEngineStatus === 'function') refreshVoiceEngineStatus(s.voiceEngine || 'tier4');
    if (typeof loadVoiceTier4Settings === 'function') loadVoiceTier4Settings(s);
    if (typeof refreshVoiceTier4Visibility === 'function') refreshVoiceTier4Visibility(s.voiceEngine || 'tier4');
    if (typeof loadVoicePicker === 'function') loadVoicePicker(s);
    if (typeof syncPttUiFromConfig === 'function') syncPttUiFromConfig();
    // Embedding settings. Default mirrors DEFAULT_EMBEDDING_PROVIDER in
    // src/embedding-providers/types.ts — 'local' (built-in, no Ollama). Keep in
    // sync with that constant; plain JS can't import the TS source of truth.
    set('cfg-emb-provider', s.embeddingProvider || 'local');
    set('cfg-emb-model', s.embeddingModel || '');
    onEmbProviderChange(s.embeddingProvider || 'local');
    // Not awaited — it probes the live provider and must never delay the
    // settings render; it paints its own status host when the server answers.
    if (typeof renderSetupStatus === 'function') renderSetupStatus();
    // Show/hide XTTS sections based on engine
    if (s.ttsEngine) onTtsEngineChange(s.ttsEngine);
  } catch {}
  checkSyncStatus();
}

// ── Server fields that require a restart (workspace location, port) ──
// Picking a new folder or committing a new port pops a confirm-restart prompt
// right then: accept → persist + restart now (the server reboot migrates the
// workspace and rebinds the port); cancel → revert the field. The desktop app
// uses native dialogs + an in-place server restart; a plain browser falls back
// to a save + a manual-restart notice.

async function pickWorkspaceFolder() {
  const wsEl = document.getElementById('cfg-workspace');
  if (!wsEl) return;
  if (!window.desktop?.selectFolder) {
    alert('The folder picker is only available in the desktop app — type the workspace path manually here in the browser.');
    return;
  }
  const picked = await window.desktop.selectFolder({ title: 'Choose workspace folder', defaultPath: wsEl.value || undefined });
  if (!picked) return; // user canceled the OS picker
  const prev = wsEl.dataset.loaded ?? wsEl.value;
  if (picked === prev) { wsEl.value = picked; return; } // unchanged
  wsEl.value = picked;
  await applyServerChangeWithRestart('workspace', picked, prev, wsEl);
}

function onPortFieldChange() {
  const el = document.getElementById('cfg-port');
  if (!el) return;
  const prev = el.dataset.loaded ?? String(location.port || '7007');
  const val = (el.value || '').trim();
  if (!val || val === prev) return; // no real change
  applyServerChangeWithRestart('port', parseInt(val, 10), prev, el);
}

async function applyServerChangeWithRestart(kind, value, prev, el) {
  const human = kind === 'workspace' ? 'workspace location' : 'port';
  const detail = kind === 'workspace'
    ? 'Local Agent X will restart and move your existing files to the new workspace.'
    : 'Local Agent X will restart to listen on the new port.';
  let ok;
  if (window.desktop?.confirm) {
    ok = await window.desktop.confirm({ message: `Apply the new ${human} and restart now?`, detail, okLabel: 'Restart now' });
  } else {
    ok = confirm(`Apply the new ${human}? Local Agent X must restart to take effect.`);
  }
  if (!ok) { el.value = prev; return; } // revert the field — change abandoned
  try {
    const reply = await postSettings({ [kind]: value });
    if (kind === 'workspace') {
      const problem = await settleWorkspace(reply, value.trim(), prev, el);
      if (problem) { alert(problem); return; }
    } else {
      el.dataset.loaded = String(value);
    }
  } catch (e) {
    alert('Failed to save the new ' + human + ': ' + e.message);
    el.value = prev;
    return;
  }
  if (window.desktop?.restartServer) {
    // Reboots the server child (its loadConfig migrates the workspace + rebinds
    // the port) and reloads the window to the new port. Page reloads here.
    await window.desktop.restartServer();
  } else {
    alert('Saved. Quit and relaunch Local Agent X to apply the new ' + human + '.');
  }
}
