// ── Settings: Tool Policy category toggles ──
//
// Three boolean kill-switches (Shell, HTTP, Browser) that the server
// enforces at tool-pre-dispatch. Persists through the generic
// /api/settings endpoint — the runtime-settings schema in
// src/settings-schema.ts mirrors these into config.json + ctx.config so
// the gate reads the live value on the very next tool call (no restart).

async function loadToolPolicyToggles() {
  try {
    const r = await apiFetch('/api/settings');
    if (!r.ok) return;
    const s = await r.json();
    setToolPolicyToggle('tp-toggle-shell',   s.enableShell   !== false);
    setToolPolicyToggle('tp-toggle-http',    s.enableHttp    !== false);
    setToolPolicyToggle('tp-toggle-browser', s.enableBrowser !== false);
    setToolPolicyToggle('tp-toggle-ui-events', s.enableUiEventBus !== false);
    // Supervised browser defaults OFF (=== true) — the browser is autonomous
    // out of the box; supervision is the opt-in.
    setToolPolicyToggle('tp-toggle-supervised-browser', s.supervisedBrowser === true);
    // Sensitive-page read ladder (enum select, default "ask").
    const secrecySelect = document.getElementById('tp-select-browser-secrecy');
    if (secrecySelect) secrecySelect.value = s.browserSecrecy || 'ask';
    // Folders a paired phone may browse (File Access card); the workspace unless saved otherwise.
    const phoneFolders = document.getElementById('tp-select-phone-folders');
    if (phoneFolders) phoneFolders.value = s.phoneFolderBrowsing === 'computer' ? 'computer' : 'workspace';
    // Computer control + phone remote control both default OFF (=== true).
    setToolPolicyToggle('tp-toggle-computer', s.enableComputerControl === true);
    setToolPolicyToggle('tp-toggle-remote', s.enableRemoteControl === true);
    // Handler mode asking before a send, a purchase or a delete defaults ON (!== false).
    setToolPolicyToggle('tp-toggle-handler-asks', s.handlerAsksFirst !== false);
    setToolPolicyToggle('tp-toggle-local-only', s.localOnlyMode === true);
    applyLocalOnlyUi(s.localOnlyMode === true);
    // Default image engine (Settings → Media) defaults to Grok.
    paintImageEngine(s.imageEngine === 'chatgpt' ? 'chatgpt' : 'grok');
    // Paid API keys for images and video default OFF (=== true).
    setToolPolicyToggle('cfg-toggle-paid-media', s.allowPaidMediaApis === true);
    // Deliverable verification pass defaults ON (!== false).
    setToolPolicyToggle('tp-toggle-verify-deliverables', s.verifyDeliverables !== false);
    // Review of a code worker's change before it merges defaults ON (!== false).
    setToolPolicyToggle('tp-toggle-worker-code-review', s.workerCodeReview !== false);
    // Provider failover for background runs (Settings → AI & Models) defaults OFF (=== true).
    setToolPolicyToggle('cfg-toggle-runtime-failover', s.allowRuntimeFailover === true);
    // Regression-audit gate's optional second-provider target. Empty (default)
    // = same-model fresh-context audit; the select's blank option covers that.
    const auditProviderSelect = document.getElementById('tp-select-regression-audit-provider');
    if (auditProviderSelect) auditProviderSelect.value = s.regressionAuditProvider || '';
    const auditModelInput = document.getElementById('tp-input-regression-audit-model');
    if (auditModelInput) auditModelInput.value = s.regressionAuditModel || '';
    // developer_mode defaults OFF (=== true), unlike the kill-switches above
    // which default ON (!== false). The card only renders on installs where
    // self_edit can exist at all (git checkout) — packaged installs hide it —
    // or while the setting is on, so the status-bar badge always leads to an
    // off switch.
    const devCard = document.getElementById('dev-mode-card');
    if (devCard) devCard.style.display = s.selfEditAvailable === true || s.developer_mode === true ? '' : 'none';
    setToolPolicyToggle('tp-toggle-developer-mode', s.developer_mode === true);
  } catch (e) { console.warn('[tool-policy] load failed', e); }
}

function setToolPolicyToggle(id, on) {
  const el = document.getElementById(id);
  if (!el) return;
  if (on) el.classList.add('on'); else el.classList.remove('on');
}

// Enum settings (e.g. browserSecrecy) save through the same generic
// endpoint as the toggles; on failure, re-load so the select shows the
// value that actually persisted.
async function toolPolicySelect(field, value) {
  try {
    const r = await apiFetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: value })
    });
    if (!r.ok) throw new Error('save failed');
  } catch (e) {
    console.warn('[tool-policy] save failed', e);
    loadToolPolicyToggles();
  }
}

function paintImageEngine(engine) {
  document.querySelectorAll('#cfg-image-engine .seg-btn').forEach(b => {
    const on = b.dataset.engine === engine;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

// Paint the pick right away; toolPolicySelect re-reads the card on failure.
function setImageEngine(engine) {
  paintImageEngine(engine);
  return toolPolicySelect('imageEngine', engine);
}

async function toolPolicyToggle(field, el) {
  const willBeOn = !el.classList.contains('on');
  // Optimistic UI flip — revert on failure.
  if (willBeOn) el.classList.add('on'); else el.classList.remove('on');
  try {
    const r = await apiFetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [field]: willBeOn })
    });
    if (!r.ok) throw new Error('save failed');
    if (field === 'localOnlyMode') applyLocalOnlyUi(willBeOn);
  } catch (e) {
    console.warn('[tool-policy] save failed', e);
    // Revert
    if (willBeOn) el.classList.remove('on'); else el.classList.add('on');
  }
}

function applyLocalOnlyUi(enabled) {
  const status = document.getElementById('local-only-status');
  if (status) status.textContent = enabled
    ? 'On. Cloud providers and auth, internet and subprocess tools, remote MCP, remote connectors and integrations, messaging bridges, account presence, sync, and updates are blocked. Saved choices return when this mode is turned off.'
    : 'Off. Remote providers and integrations may connect when configured.';
  document.querySelectorAll('[data-local-only-auth-title], [data-local-only-update-title]').forEach(title => {
    const card = title.closest('.section-card');
    if (card) card.style.display = enabled ? 'none' : '';
  });
  for (const tab of ['integrations', 'whatsapp', 'sync', 'mobile']) {
    const pill = document.querySelector(`.tab-pill[data-tab="${tab}"]`);
    if (pill) pill.style.display = enabled ? 'none' : '';
  }
  const provider = document.getElementById('cfg-provider');
  if (provider) {
    [...provider.options].forEach(option => {
      option.disabled = enabled && option.value !== 'local' && option.value !== 'custom';
      option.hidden = option.disabled;
    });
    if (enabled && provider.value !== 'local' && provider.value !== 'custom') {
      provider.value = 'local';
      onProviderChange('local', true);
    }
  }
  const embeddings = document.getElementById('cfg-emb-provider');
  if (embeddings) {
    [...embeddings.options].forEach(option => {
      option.disabled = enabled && !['ollama', 'local', 'none'].includes(option.value);
      option.hidden = option.disabled;
    });
    if (enabled && embeddings.selectedOptions[0]?.disabled) {
      embeddings.value = 'local';
      onEmbProviderChange('local');
    }
  }
}

window.applyLocalOnlyUi = applyLocalOnlyUi;

document.addEventListener('DOMContentLoaded', loadToolPolicyToggles);
