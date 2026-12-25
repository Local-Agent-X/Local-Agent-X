// ── Settings: Onboarding Wizard ──
//
// First-run wizard: provider pick → connect (OAuth or API key) → voice
// preference → done. Server-side `onboarded` flag in settings.json + a
// localStorage `lax_onboarded` mirror so port changes don't re-trigger.
//
// Extracted from settings.js.
//
// External deps:
//   apiFetch, apiPost     (shared.js)
//   newChat               (app.js)
//   laxProviderRegistry   (provider-registry.js)

let _onboardStep = 0;
let _onboardProvider = '';
// First cloud model returned by a successful Ollama Cloud connect, so
// finishOnboarding can pre-select a working model (cloud catalog is dynamic,
// so there's no static default to fall back on).
let _onboardCloudModel = '';
const ONBOARD_TOTAL = 5;

async function shouldShowOnboarding() {
  // Server is authoritative — localStorage is a fast-path cache for the
  // positive case only, never a gate. Without this, wiping ~/.lax/ for a
  // fresh-install test doesn't touch ~/Library/Application Support/
  // local-agent-x-desktop/Local Storage/, so a previous install's
  // `lax_onboarded=1` flag survives the wipe and the wizard never
  // fires on the re-install. First-time users never hit this bug (no
  // prior localStorage), only re-installers — which made it invisible
  // until the fresh-install test today caught it.
  //
  // The r.ok / d.ok guards below are load-bearing: a 401/500/timeout
  // would otherwise return `{ error: "..." }`, the code would treat
  // `s.onboarded` as undefined, fall through to /api/providers, treat
  // THAT error the same way, hit line "no active provider" and CLEAR
  // localStorage — turning a transient network blip into a permanent
  // wizard-loop on every subsequent reload. Real failure (2026-05-23):
  // existing user on Electron reload triggered the wizard despite
  // settings.json having `onboarded: true` on disk.
  try {
    const r = await apiFetch('/api/settings');
    if (!r.ok) throw new Error('settings ' + r.status);
    const s = await r.json();
    if (s.onboarded) { localStorage.setItem('lax_onboarded', '1'); return false; }
    // Only count as onboarded if a provider is ACTIVE (has working
    // credentials), not just "registered" in the catalog. /api/providers
    // returns local/ollama + ollama-cloud as registered entries even when
    // the user has zero auth — counting registered-but-not-active here
    // caused the 2026-05-17 bug: fresh install marked itself onboarded
    // because Ollama was running, so the first-run wizard never appeared
    // and Getting Started's "Connect an AI provider" was pre-checked
    // while the user actually had no provider connected.
    const p = await apiFetch('/api/providers');
    if (!p.ok) throw new Error('providers ' + p.status);
    const d = await p.json();
    const hasActive = (d.current && d.current.provider) || (Array.isArray(d.providers) && d.providers.some(pr => pr.active));
    if (hasActive) {
      localStorage.setItem('lax_onboarded', '1');
      apiFetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ onboarded: true }) }).catch(() => {});
      return false;
    }
    // Server says not-onboarded and no active provider — clear any stale
    // localStorage flag so the wizard fires on every subsequent page
    // load until the user actually connects something.
    localStorage.removeItem('lax_onboarded');
    return true;
  } catch {
    // Server unreachable or errored — fall back to localStorage so we
    // don't re-prompt a user who's already onboarded. Do NOT wipe the
    // flag here; that's the self-reinforcing-loop trap.
    return !localStorage.getItem('lax_onboarded');
  }
}

function showOnboarding() {
  const overlay = document.createElement('div');
  overlay.id = 'onboarding-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', 'Welcome wizard');
  overlay.innerHTML = `
    <div id="onboarding-modal">
      <div id="onboarding-steps">
        <div class="onboarding-step active" data-step="0">
          <div class="onboarding-hero"><img src="/agent-x-portrait.png" alt="Local Agent X" class="onboarding-hero-img" draggable="false"></div>
          <h2 class="onboarding-title">Welcome to Local Agent X</h2>
          <p class="onboarding-desc">Your personal AI agent that runs locally. Let's get you set up in 3 quick steps.</p>
        </div>
        <div class="onboarding-step" data-step="1">
          <h2 class="onboarding-title">Choose Your AI Provider</h2>
          <p class="onboarding-desc">Select which AI model to use. You can change this later in Settings.</p>
          <div class="onboarding-options">
            <button class="onboarding-option" onclick="selectOnboardProvider('xai')"><strong>xAI Grok</strong><br><span style="color:var(--muted);font-size:.72rem">SuperGrok / X Premium+ or API key</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('gemini')"><strong>Google Gemini</strong><br><span style="color:var(--muted);font-size:.72rem">API key from ai.google.dev</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('codex')"><strong>OpenAI Codex</strong><br><span style="color:var(--muted);font-size:.72rem">Free with ChatGPT</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('anthropic')"><strong>Anthropic Claude</strong><br><span style="color:var(--muted);font-size:.72rem">Subscription sign-in or API key</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('local')"><strong>Local (Ollama)</strong><br><span style="color:var(--muted);font-size:.72rem">Runs on your GPU</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('ollama-cloud')"><strong>Ollama Cloud</strong><br><span style="color:var(--muted);font-size:.72rem">Hosted models — just an API key</span></button>
            <button class="onboarding-option" onclick="selectOnboardProvider('custom')" style="opacity:.7"><strong>Custom Provider</strong><br><span style="color:var(--muted);font-size:.72rem">Any OpenAI-compatible API</span></button>
          </div>
        </div>
        <div class="onboarding-step" data-step="2">
          <h2 class="onboarding-title">Connect Your Account</h2>
          <p class="onboarding-desc" id="ob-connect-desc">Sign in or enter your API key to start chatting.</p>
          <div id="ob-connect-content" style="display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:12px">
            <!-- Populated dynamically based on provider selection -->
          </div>
          <p id="ob-connect-status" style="color:var(--accent);font-size:.8rem;margin-top:8px;text-align:center"></p>
        </div>
        <div class="onboarding-step" data-step="3">
          <h2 class="onboarding-title">Voice Settings</h2>
          <p class="onboarding-desc">Agent X supports hands-free voice chat. Enable it now or later.</p>
          <div class="onboarding-options">
            <button class="onboarding-option" onclick="selectOnboardVoice(true)"><strong>Enable Voice</strong><br><span style="color:var(--muted);font-size:.72rem">Mic + TTS</span></button>
            <button class="onboarding-option" onclick="selectOnboardVoice(false)"><strong>Text Only</strong><br><span style="color:var(--muted);font-size:.72rem">Keyboard input</span></button>
          </div>
        </div>
        <div class="onboarding-step" data-step="4">
          <h2 class="onboarding-title">You're All Set!</h2>
          <p class="onboarding-desc">Start chatting with your agent. Use Ctrl+K anytime to open the command palette.</p>
          <div class="onboarding-art onboarding-art-bolt"><svg viewBox="0 0 24 24" width="46" height="46" fill="currentColor" aria-hidden="true"><path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/></svg></div>
        </div>
      </div>
      <div class="onboarding-nav">
        <button class="action-btn secondary" id="ob-back" onclick="onboardStep(-1)" style="visibility:hidden">Back</button>
        <div class="onboarding-dots" id="ob-dots"></div>
        <button class="action-btn primary" id="ob-next" onclick="onboardStep(1)">Get Started</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  updateOnboardingUI();
}

function onboardStep(dir) {
  stopOnboardAuthPoll(); // any navigation cancels an in-flight sign-in watch
  _onboardStep += dir;
  if (_onboardStep >= ONBOARD_TOTAL) { finishOnboarding(); return; }
  if (_onboardStep < 0) _onboardStep = 0;
  updateOnboardingUI();
}

function updateOnboardingUI() {
  document.querySelectorAll('.onboarding-step').forEach(el => {
    el.classList.toggle('active', parseInt(el.dataset.step) === _onboardStep);
  });
  const back = document.getElementById('ob-back');
  const next = document.getElementById('ob-next');
  const dots = document.getElementById('ob-dots');
  if (back) back.style.visibility = _onboardStep > 0 ? 'visible' : 'hidden';
  if (next) next.textContent = _onboardStep === ONBOARD_TOTAL - 1 ? 'Start Chatting' : (_onboardStep === 0 ? 'Get Started' : 'Next');
  if (dots) dots.innerHTML = Array.from({ length: ONBOARD_TOTAL }, (_, i) => `<span class="ob-dot${i === _onboardStep ? ' active' : ''}"></span>`).join('');

  if (_onboardStep === 2) populateConnectStep();
}

// Shared "— OR USE AN API KEY —" block for the connect step. `opts.divider`
// (default true) shows the separator when an OAuth button sits above it;
// `opts.primary` makes Save the primary action for key-only providers.
function obApiKeyBlock(provider, secretName, placeholder, hint, opts = {}) {
  const divider = opts.divider === false ? '' :
    '<span style="color:var(--muted);font-size:.7rem;letter-spacing:.04em;margin-top:16px">— OR USE AN API KEY —</span>';
  const cls = opts.primary ? 'primary' : 'secondary';
  return `${divider}
      <input type="password" id="ob-api-key" placeholder="${placeholder}" style="width:100%;max-width:360px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem">
      <button class="action-btn ${cls}" onclick="onboardSaveKey('${provider}','${secretName}')" style="padding:8px 24px">Save Key</button>
      <span style="color:var(--muted);font-size:.72rem">${hint}</span>`;
}

function populateConnectStep() {
  const container = document.getElementById('ob-connect-content');
  const desc = document.getElementById('ob-connect-desc');
  const status = document.getElementById('ob-connect-status');
  if (!container) return;

  if (_onboardProvider === 'codex') {
    desc.textContent = 'Sign in with ChatGPT (free), or paste an OpenAI API key.';
    container.innerHTML = `
      <button class="action-btn primary" onclick="onboardOAuth('openai')" style="padding:10px 32px;font-size:1rem">Sign In with OpenAI</button>
      <span style="color:var(--muted);font-size:.75rem">Requires a ChatGPT account (free tier works)</span>
      ${obApiKeyBlock('openai', 'OPENAI_API_KEY', 'sk-...', 'Get one at platform.openai.com/api-keys')}
    `;
  } else if (_onboardProvider === 'anthropic') {
    desc.textContent = 'Sign in with your Claude subscription, or paste an Anthropic API key.';
    container.innerHTML = `
      <button class="action-btn primary" onclick="onboardOAuth('anthropic')" style="padding:10px 32px;font-size:1rem">Sign In with Claude</button>
      <span style="color:var(--muted);font-size:.75rem">Max / Pro subscription — approve in the browser, nothing to install</span>
      ${obApiKeyBlock('anthropic-api', 'ANTHROPIC_API_KEY', 'sk-ant-api03-...', 'Get one at console.anthropic.com — pay-as-you-go, billed to your Anthropic account')}
    `;
  } else if (_onboardProvider === 'xai') {
    desc.textContent = 'Sign in with SuperGrok / X Premium+, or paste an xAI API key.';
    container.innerHTML = `
      <button class="action-btn primary" onclick="onboardOAuth('xai')" style="padding:10px 32px;font-size:1rem">Sign In with xAI</button>
      <span style="color:var(--muted);font-size:.75rem">SuperGrok / X Premium+ subscription required for OAuth</span>
      <details style="margin-top:10px;width:100%;max-width:360px;font-size:.8rem">
        <summary style="cursor:pointer;color:var(--muted)">Browser couldn't reach the app? Paste the code from xAI</summary>
        <div style="display:flex;flex-direction:column;align-items:stretch;gap:6px;margin-top:8px">
          <input type="text" id="ob-xai-code" placeholder="paste code from xAI consent page" style="width:100%;padding:8px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.85rem;font-family:var(--mono)">
          <button class="action-btn secondary" onclick="onboardExchangeXaiCode()" style="padding:6px 16px">Submit Code</button>
        </div>
      </details>
      <div style="margin-top:18px;display:flex;flex-direction:column;align-items:center;gap:8px;width:100%;max-width:360px">
        <span style="color:var(--muted);font-size:.7rem;letter-spacing:.04em">— OR USE AN API KEY —</span>
        <input type="password" id="ob-api-key" placeholder="xai-..." style="width:100%;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem">
        <button class="action-btn secondary" onclick="onboardSaveKey('xai','XAI_API_KEY')" style="padding:8px 24px">Save Key</button>
        <span style="color:var(--muted);font-size:.72rem">Get one at console.x.ai</span>
      </div>
    `;
  } else if (_onboardProvider === 'openai') {
    desc.textContent = 'Enter your OpenAI API key.';
    container.innerHTML = `
      <input type="password" id="ob-api-key" placeholder="sk-..." style="width:100%;max-width:360px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem">
      <button class="action-btn primary" onclick="onboardSaveKey('openai','OPENAI_API_KEY')" style="padding:8px 24px">Save Key</button>
      <span style="color:var(--muted);font-size:.75rem">Get your key at platform.openai.com/api-keys</span>
    `;
  } else if (_onboardProvider === 'gemini') {
    desc.textContent = 'Paste your Google Gemini API key.';
    container.innerHTML = obApiKeyBlock('gemini', 'GEMINI_API_KEY', 'AIza...', 'Get one at ai.google.dev', { divider: false, primary: true });
  } else if (_onboardProvider === 'custom') {
    desc.textContent = 'Connect any OpenAI-compatible endpoint.';
    container.innerHTML = `
      <input type="text" id="ob-custom-url" placeholder="https://api.example.com/v1" style="width:100%;max-width:360px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.85rem;font-family:var(--mono)">
      <input type="password" id="ob-api-key" placeholder="Enter API key..." style="width:100%;max-width:360px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem">
      <button class="action-btn primary" onclick="onboardSaveCustom()" style="padding:8px 24px">Save</button>
      <span style="color:var(--muted);font-size:.72rem">Any OpenAI-compatible API (e.g. https://api.deepseek.com/v1)</span>
    `;
  } else if (_onboardProvider === 'local') {
    desc.textContent = 'Make sure Ollama is running on your machine.';
    container.innerHTML = `
      <span style="color:var(--muted);font-size:.85rem">Ollama should be running at localhost:11434</span>
      <button class="action-btn secondary" onclick="onboardCheckOllama()" style="padding:8px 24px">Check Connection</button>
    `;
  } else if (_onboardProvider === 'ollama-cloud') {
    desc.textContent = 'Paste your Ollama Cloud (Turbo) API key to run hosted models — no local GPU needed.';
    container.innerHTML = `
      <input type="password" id="ob-api-key" placeholder="Paste your Ollama API key..." style="width:100%;max-width:360px;padding:10px;border-radius:8px;border:1px solid var(--border);background:var(--surface);color:var(--text);font-size:.9rem">
      <button class="action-btn primary" onclick="onboardConnectOllamaCloud()" style="padding:8px 24px">Connect</button>
      <span style="color:var(--muted);font-size:.72rem">Get a key at ollama.com/settings/keys</span>
    `;
  } else {
    desc.textContent = 'Go back and select a provider first.';
    container.innerHTML = '';
  }
  if (status) status.textContent = '';

  // If this provider is already signed in (re-running onboarding, or returning
  // to this step after login), show the connected state instead of the button.
  stopOnboardAuthPoll();
  const oauthType = _onboardProvider === 'codex' ? 'openai'
    : (OB_OAUTH[_onboardProvider] ? _onboardProvider : null);
  if (oauthType) {
    obIsAuthed(oauthType).then(ok => {
      if (ok && _onboardStep === 2 && _onboardProvider === (oauthType === 'openai' ? 'codex' : oauthType)) {
        renderOnboardConnected(oauthType);
      }
    });
  }
}

// Waits for a save's apiPost; throws with the server's reason unless the server
// says it saved (apiPost returns a refusal like any other reply).
async function onboardSaved(post) {
  const reply = await post;
  if (reply?.error || !reply?.ok) throw new Error(reply?.error || 'the server did not confirm the save');
}

function showOnboardSaveFailure(what, e) {
  const status = document.getElementById('ob-connect-status');
  if (status) { status.style.color = 'var(--err, #c66)'; status.textContent = `${what}: ${e.message}`; }
}

async function onboardSaveKey(provider, secretName) {
  const input = document.getElementById('ob-api-key');
  const status = document.getElementById('ob-connect-status');
  if (!input || !input.value.trim()) {
    if (status) status.textContent = 'Please enter your API key.';
    return;
  }
  try {
    await onboardSaved(apiPost('/api/secrets', { name: secretName, value: input.value.trim() }));
    // Route finishOnboarding to the key-based provider — e.g. picking
    // "OpenAI Codex" then saving a key means the real provider is "openai",
    // not the OAuth "codex".
    _onboardProvider = provider;
    if (status) { status.style.color = 'var(--accent)'; status.textContent = 'Key saved securely! Click Next to continue.'; }
    input.value = '';
    input.placeholder = '••••••••  (saved)';
  } catch (e) {
    showOnboardSaveFailure('Your API key was NOT saved', e);
  }
}

async function onboardSaveCustom() {
  const url = (document.getElementById('ob-custom-url')?.value || '').trim();
  const input = document.getElementById('ob-api-key');
  const status = document.getElementById('ob-connect-status');
  if (!input || !input.value.trim()) { if (status) status.textContent = 'Please enter your API key.'; return; }
  let notSaved = url ? 'The address and your API key were NOT saved' : 'Your API key was NOT saved';
  try {
    if (url) {
      await onboardSaved(apiPost('/api/settings', { customBaseUrl: url }));
      notSaved = 'The address was saved, but your API key was NOT saved';
    }
    await onboardSaved(apiPost('/api/secrets', { name: 'CUSTOM_API_KEY', value: input.value.trim() }));
    _onboardProvider = 'custom';
    if (status) { status.style.color = 'var(--accent)'; status.textContent = 'Saved! Click Next to continue.'; }
    input.value = '';
    input.placeholder = '••••••••  (saved)';
  } catch (e) {
    showOnboardSaveFailure(notSaved, e);
  }
}

async function onboardCheckOllama() {
  const status = document.getElementById('ob-connect-status');
  const show = (color, text) => { if (status) { status.style.color = color; status.textContent = text; } };
  const failed = 'var(--err, #c66)';
  let res;
  try {
    res = await apiFetch('/api/models/local');
  } catch (e) {
    show(failed, 'Could not connect to Ollama. Make sure it is running.');
    return;
  }
  // A body that isn't JSON is a failed check too, told by its status below.
  const data = await res.json().catch(() => null);
  if (res.status === 502 && data?.error) {
    // The route's answer when Ollama isn't running; it says how to start it.
    show(failed, data.error);
  } else if (!res.ok) {
    show(failed, `The Ollama check failed: ${data?.error || 'HTTP ' + res.status}`);
  } else if (!Array.isArray(data?.models)) {
    show(failed, 'The Ollama check failed: unexpected reply');
  } else if (data.models.length === 0) {
    show('var(--accent)', 'Ollama is running but no models found. Run: ollama pull llama3');
  } else {
    const names = data.models.slice(0, 3).map(m => m.name).join(', ') + (data.models.length > 3 ? ', …' : '');
    show('var(--accent)', `Ollama connected! Found ${data.models.length} model(s): ${names}`);
  }
}

async function onboardConnectOllamaCloud() {
  const input = document.getElementById('ob-api-key');
  const status = document.getElementById('ob-connect-status');
  if (!input || !input.value.trim()) {
    if (status) { status.style.color = 'var(--err, #c66)'; status.textContent = 'Please enter your API key.'; }
    return;
  }
  if (status) { status.style.color = 'var(--muted)'; status.textContent = 'Connecting...'; }
  // Same contract as the settings panel's connectOllamaCloud(): save the
  // secret, then test-cloud validates it and returns the live model list.
  // test-cloud tries the stored key, so after a refused save it would answer
  // for an older one.
  try {
    await onboardSaved(apiPost('/api/secrets', { name: 'OLLAMA_CLOUD_API_KEY', value: input.value.trim() }));
  } catch (e) {
    showOnboardSaveFailure('Your API key was NOT saved', e);
    return;
  }
  try {
    const j = await apiPost('/api/ollama/test-cloud', {});
    if (j && j.ok) {
      _onboardProvider = 'ollama-cloud';
      _onboardCloudModel = (j.models && j.models[0]) || '';
      if (status) { status.style.color = 'var(--accent)'; status.textContent = `Connected · ${j.modelCount} model${j.modelCount === 1 ? '' : 's'}. Click Next to continue.`; }
      input.value = '';
      input.placeholder = '••••••••  (saved)';
    } else {
      if (status) { status.style.color = 'var(--err, #c66)'; status.textContent = `Failed: ${(j && j.error) || 'unreachable'}`; }
    }
  } catch (e) {
    if (status) { status.style.color = 'var(--err, #c66)'; status.textContent = 'Failed to connect. Try again.'; }
  }
}

function selectOnboardProvider(provider) {
  _onboardProvider = provider;
  // Picking a provider jumps straight to its connect step — no separate
  // "select, then click Next". Back returns here to switch providers.
  onboardStep(1);
}

function selectOnboardVoice(enabled) {
  document.querySelectorAll('[data-step="3"] .onboarding-option').forEach(b => b.classList.remove('selected'));
  event.currentTarget.classList.add('selected');
}

// Lanes whose models are the user's own (what Ollama has pulled, what a custom
// endpoint serves): their registry default is a placeholder, so onboarding
// picks none. Ollama Cloud takes the first model its connect step found.
const OB_OWN_MODEL_LANES = new Set(['local', 'custom', 'ollama-cloud']);

async function finishOnboarding() {
  localStorage.setItem('lax_onboarded', '1');
  // Also save server-side so it survives port changes.
  apiFetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ onboarded: true }) }).catch(() => {});
  if (_onboardProvider) {
    const s = JSON.parse(localStorage.getItem('lax_settings') || '{}');
    s.provider = _onboardProvider;
    // Every other lane starts on its own declared default (src/providers/
    // registry.ts, through laxProviderRegistry). A list kept here drifted
    // behind it, down to a model a ChatGPT plan refuses. With the registry
    // unreachable, the server runs the lane's default in place of any model
    // the lane doesn't serve (src/agent-request/resolve-provider.ts).
    if (!OB_OWN_MODEL_LANES.has(_onboardProvider)) {
      const lane = (await laxProviderRegistry()).find(p => p.id === _onboardProvider);
      if (lane && lane.defaultModel) s.model = lane.defaultModel;
    }
    // Cloud catalog is dynamic — use the first model the connect step found.
    if (_onboardProvider === 'ollama-cloud' && _onboardCloudModel) s.model = _onboardCloudModel;
    localStorage.setItem('lax_settings', JSON.stringify(s));
    apiPost('/api/settings', { provider: s.provider, model: s.model }).catch(() => {});
  }
  const overlay = document.getElementById('onboarding-overlay');
  if (overlay) overlay.remove();
  newChat();
  // The status bar's provider picker was built at page load (before the user
  // connected anything in the wizard) — refresh it so the just-connected
  // provider is selectable without a reload.
  window.refreshProviderPicker?.();
}
