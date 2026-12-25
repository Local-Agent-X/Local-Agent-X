// ── Settings: Local Ollama + Ollama Cloud ──
//
// Local model discovery (curl http://localhost:11434/api/tags), Ollama
// Cloud authentication + model fetch + status pill, plus the helper
// that auto-starts a stopped Ollama daemon. Lives separately from the
// generic provider/key UI because the surface here is Ollama-specific.

// The Model box never swaps in a model the user did not choose. The model in
// use (the saved one, or on a reload of the list whatever the box shows) stays
// selected: as itself when the list holds it, else as an option of its own whose
// label says why. An untouched SAVE therefore stores the same model again.
//
// Each option carries the provider it was listed for, so an answer that arrives
// after the box moved on to another provider can be told apart and dropped.

function savedModelChoice() {
  try {
    return JSON.parse(localStorage.getItem('lax_settings') || '{}');
  } catch { /* corrupt cache: the next page load re-primes it from the server */ return {}; }
}

function modelBoxShows(sel, provider) {
  return sel.options[sel.selectedIndex]?.dataset.provider === provider;
}

function fillModelBox(sel, provider, options, chosen) {
  sel.replaceChildren(...options.map(({ value, label }) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    option.dataset.provider = provider;
    return option;
  }));
  if (chosen) sel.value = chosen;
}

// Before the request. False when this is a reload and the box has moved on to
// another provider.
function startModelList(sel, provider, reload) {
  if (reload && !modelBoxShows(sel, provider)) return false;
  const saved = savedModelChoice();
  const held = reload ? sel.value : (saved.provider === provider && saved.model) || '';
  fillModelBox(sel, provider, [{ value: held, label: held ? `${held} (loading list...)` : 'Loading...' }]);
  return true;
}

// The list did not load, or is empty: the held model alone, or `message` when there is none.
function showNoModelList(sel, provider, why, message) {
  const held = sel.value;
  fillModelBox(sel, provider, [{ value: held, label: held ? `${held} (${why})` : message }]);
}

function showModelList(sel, provider, options) {
  const held = sel.value;
  const chosen = held || savedModelChoice().model;
  const listed = options.some(o => o.value === chosen);
  const kept = held && !listed ? [{ value: held, label: `${held} (not in your list)` }] : [];
  fillModelBox(sel, provider, [...kept, ...options], listed ? chosen : held);
}

async function loadLocalModels(reload) {
  const sel = document.getElementById('cfg-model-select');
  const statusEl = document.getElementById('ollama-status');
  if (!sel || !startModelList(sel, 'local', reload)) return;
  try {
    const data = await apiJson('/api/models/local');
    if (!modelBoxShows(sel, 'local')) return;
    if (data.error) {
      showNoModelList(sel, 'local', 'list could not be loaded', 'Ollama not reachable');
      if (statusEl) statusEl.innerHTML = `<span class="status-badge err"><span class="status-dot"></span> Not running</span> <button class="btn" onclick="startOllama()" id="btn-start-ollama" style="padding:4px 12px;font-size:.72rem;color:var(--accent);margin-left:8px">Start Ollama</button>`;
      return;
    }
    const models = data.models || [];
    if (models.length === 0) {
      showNoModelList(sel, 'local', 'not in your list', 'No models found');
      if (statusEl) statusEl.innerHTML = '<span class="status-badge warn"><span class="status-dot"></span> Running — no models</span> <span style="font-size:.7rem;color:var(--muted)">Run <code style="background:var(--bg2);padding:2px 6px;border-radius:4px">ollama pull llama3</code> to download a model</span>';
      return;
    }
    showModelList(sel, 'local', models.map(m => {
      const sizeGB = m.size ? (m.size / 1024 / 1024 / 1024).toFixed(1) + ' GB' : '';
      return { value: m.name, label: m.name + (sizeGB ? ' (' + sizeGB + ')' : '') };
    }));
    if (statusEl) statusEl.innerHTML = `<span class="status-badge ok"><span class="status-dot"></span> Running — ${models.length} model${models.length > 1 ? 's' : ''} available</span> <button class="btn" onclick="loadLocalModels(true)" style="padding:4px 10px;font-size:.7rem;margin-left:8px">Refresh</button>`;
  } catch {
    if (!modelBoxShows(sel, 'local')) return;
    showNoModelList(sel, 'local', 'list could not be loaded', 'Ollama not running');
    if (statusEl) statusEl.innerHTML = `<span class="status-badge err"><span class="status-dot"></span> Not running</span> <button class="btn" onclick="startOllama()" id="btn-start-ollama" style="padding:4px 12px;font-size:.72rem;color:var(--accent);margin-left:8px">Start Ollama</button>`;
  }
}

async function loadOllamaCloudModels(reload) {
  const sel = document.getElementById('cfg-model-select');
  if (!sel || !startModelList(sel, 'ollama-cloud', reload)) return;
  try {
    const data = await apiJson('/api/providers');
    if (!modelBoxShows(sel, 'ollama-cloud')) return;
    // An error reply has no provider list; apiJson does not throw on one.
    if (!Array.isArray(data.providers)) throw new Error(data.error || 'no provider list in the reply');
    const cloud = data.providers.find(p => p.id === 'ollama-cloud');
    const models = (cloud && cloud.models) || [];
    if (models.length === 0) {
      // No key, or the server has not fetched the account's list: the reply does not say which.
      showNoModelList(sel, 'ollama-cloud', 'no list from your account yet', 'Not connected — paste your API key below');
      return;
    }
    showModelList(sel, 'ollama-cloud', models.map(m => ({ value: m, label: m })));
  } catch {
    if (!modelBoxShows(sel, 'ollama-cloud')) return;
    showNoModelList(sel, 'ollama-cloud', 'list could not be loaded', 'Failed to load cloud models');
  }
}

async function refreshOllamaCloudStatus() {
  const statusEl = document.getElementById('ollama-cloud-status');
  if (!statusEl) return;
  try {
    // Hit the test endpoint with the existing secret. Returns ok:false
    // when no key is configured — that surfaces as "Not connected"
    // without spamming a real auth attempt.
    const j = await apiPost('/api/ollama/test-cloud', {});
    if (j && j.ok) {
      statusEl.textContent = `Connected · ${j.modelCount} model${j.modelCount === 1 ? '' : 's'}`;
      statusEl.style.color = 'var(--accent)';
    } else {
      statusEl.textContent = 'Not connected';
      statusEl.style.color = 'var(--muted)';
    }
  } catch {
    statusEl.textContent = 'Not connected';
    statusEl.style.color = 'var(--muted)';
  }
}

async function connectOllamaCloud() {
  const keyInput = document.getElementById('ollama-cloud-key');
  const btn = document.getElementById('btn-ollama-cloud-connect');
  const statusEl = document.getElementById('ollama-cloud-status');
  if (!keyInput || !btn) return;
  const key = keyInput.value.trim();
  if (!key) { if (statusEl) { statusEl.textContent = 'Paste a key first'; statusEl.style.color = 'var(--err, #c66)'; } return; }
  btn.disabled = true;
  btn.textContent = 'Connecting...';
  try {
    await apiPost('/api/secrets', { name: 'OLLAMA_CLOUD_API_KEY', value: key });
    const j = await apiPost('/api/ollama/test-cloud', {});
    if (j && j.ok) {
      if (statusEl) { statusEl.textContent = `Connected · ${j.modelCount} model${j.modelCount === 1 ? '' : 's'}`; statusEl.style.color = 'var(--accent)'; }
      keyInput.value = '';
      // Refresh whichever model dropdown is currently visible. If the
      // user is on the new "Ollama Turbo (cloud)" entry, repopulate
      // its model list. Otherwise (they connected from inside the
      // Local provider's card), refresh local — though that's now a
      // legacy path since the card primarily lives under Turbo.
      const curProvider = document.getElementById('cfg-provider')?.value;
      if (curProvider === 'ollama-cloud') await loadOllamaCloudModels(true);
      else if (curProvider === 'local') await loadLocalModels(true);
      window.refreshProviderPicker?.();
    } else {
      const errMsg = (j && j.error) || 'unreachable';
      if (statusEl) { statusEl.textContent = `Failed: ${errMsg}`; statusEl.style.color = 'var(--err, #c66)'; }
    }
  } catch (e) {
    if (statusEl) { statusEl.textContent = `Error: ${e?.message || e}`; statusEl.style.color = 'var(--err, #c66)'; }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect';
  }
}

async function startOllama() {
  const btn = document.getElementById('btn-start-ollama');
  if (btn) { btn.textContent = 'Starting...'; btn.disabled = true; }
  try {
    await apiPost('/api/ollama/start', {});
    // Poll until Ollama is reachable
    let attempts = 0;
    const check = setInterval(async () => {
      attempts++;
      try {
        const data = await apiJson('/api/models/local');
        if (!data.error) {
          clearInterval(check);
          await loadLocalModels(true);
        }
      } catch {}
      if (attempts > 15) { // 15s timeout
        clearInterval(check);
        if (btn) { btn.textContent = 'Start Ollama'; btn.disabled = false; }
      }
    }, 1000);
  } catch {
    if (btn) { btn.textContent = 'Start Ollama'; btn.disabled = false; }
  }
}

