// ── Settings: Account numbers (ask before one leaves) ──
//
// The switch for the check on outgoing calls that carry a bank account number
// (IBAN), a card number or a US Social Security number. Persists through
// /api/security/data-guard; a change is broadcast so every open tab redraws.
//
// External deps (runtime globals): apiFetch (shared-api.js).

let accountNumberGuardOn = true;

function renderAccountNumberGuard(s) {
  if (!s) return;
  accountNumberGuardOn = s.enabled === true;
  const toggle = document.getElementById('account-number-guard-toggle');
  if (toggle) {
    toggle.classList.toggle('on', accountNumberGuardOn);
    toggle.setAttribute('aria-checked', String(accountNumberGuardOn));
  }
  showAccountNumberGuardNote(s.held ? 'Set by LAX_DATA_EGRESS_GUARD on this computer, so it cannot be changed here.' : '');
}

function showAccountNumberGuardNote(text) {
  const el = document.getElementById('account-number-guard-note');
  if (el) el.textContent = text;
}

async function toggleAccountNumberGuard() {
  try {
    const r = await apiFetch('/api/security/data-guard', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !accountNumberGuardOn })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { showAccountNumberGuardNote(d.error || 'The change was not saved.'); return; }
    renderAccountNumberGuard(d);
  } catch (e) {
    console.warn('[account-numbers] update failed', e);
    showAccountNumberGuardNote('The change was not saved.');
  }
}

async function loadAccountNumberGuard() {
  try {
    const r = await apiFetch('/api/security/data-guard');
    if (r.ok) renderAccountNumberGuard(await r.json());
  } catch (e) { console.warn('[account-numbers] load failed', e); }
}

document.addEventListener('DOMContentLoaded', loadAccountNumberGuard);
