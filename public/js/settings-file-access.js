// ── Settings: File Access Mode + Autonomy Profile ──
//
// "What can the agent touch?" controls — file access mode (workspace /
// expanded / unrestricted) and autonomy profile (Safe / Normal /
// Developer / Power / Autonomous / Agent in Command). File access persists to
// ~/.lax/settings.json (security layer reads it); profile persists to
// ~/.lax/autonomy-profile.json (approval-manager reads it).

// ── File Access Mode ──

const FILE_ACCESS_HINTS = {
  workspace: 'Strict: agent can only read project files and memory. Most secure.',
  common: 'Default: agent can also read Downloads, Documents, Desktop, Pictures.',
  unrestricted: 'Full access: agent can read any file on your computer. Use with trust.'
};

async function loadFileAccessMode() {
  try {
    const r = await fetch(`${API}/api/security/file-access`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } });
    const d = await r.json();
    const sel = document.getElementById('cfg-file-access');
    if (sel) sel.value = d.mode || 'common';
    const hint = document.getElementById('file-access-hint');
    if (hint) hint.textContent = FILE_ACCESS_HINTS[d.mode] || '';
  } catch {}
}

async function setFileAccessMode(mode) {
  const hint = document.getElementById('file-access-hint');
  if (hint) hint.textContent = FILE_ACCESS_HINTS[mode] || '';
  try {
    await fetch(`${API}/api/security/file-access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ mode })
    });
  } catch {}
}

let savedAutonomyProfile = null;

function showAutonomyProfile(profile) {
  savedAutonomyProfile = profile;
  const select = document.getElementById('cfg-autonomy-profile');
  if (select) select.value = profile;
  const status = document.getElementById('autonomy-profile-status');
  if (status) status.textContent = profile === 'Agent in Command'
    ? 'Agent in Command is on for your work. Security rules that require separate consent block the action without asking. Personal agents and jobs with their own profiles keep those profiles.'
    : '';
}

async function setAutonomyProfile(profile) {
  const select = document.getElementById('cfg-autonomy-profile');
  const commandMode = profile === 'Agent in Command';
  if (commandMode && !window.confirm(
    'Enable Agent in Command?\n\n' +
    'LAX will skip routine confirmations for your work. The agent can act before you review it, including changing or deleting files, sending messages, and publishing changes. Some actions cannot be undone. Security blocks still apply.\n\n' +
    'We strongly recommend against using this mode with smaller local models. They may be more susceptible to prompt injection, where a page, email, or file tricks the agent into taking an action. Frontier models can still be fooled. You can enable this mode with any model.\n\n' +
    'Select OK to accept these risks.'
  )) {
    if (savedAutonomyProfile) showAutonomyProfile(savedAutonomyProfile);
    return;
  }
  if (select) select.disabled = true;
  try {
    const response = await apiFetch('/api/autonomy/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile, acceptedAgentInCommand: commandMode })
    });
    if (!response.ok) throw new Error('Could not save the autonomy profile.');
    const saved = await response.json();
    showAutonomyProfile(saved.profile);
  } catch {
    if (savedAutonomyProfile) showAutonomyProfile(savedAutonomyProfile);
    const status = document.getElementById('autonomy-profile-status');
    if (status) status.textContent = 'Could not save the autonomy profile.';
  } finally {
    if (select) select.disabled = false;
  }
}

// Load saved autonomy profile on settings page open
document.addEventListener('DOMContentLoaded', async () => {
  const select = document.getElementById('cfg-autonomy-profile');
  if (select) select.disabled = true;
  try {
    const res = await apiFetch('/api/autonomy/profile');
    if (!res.ok) return;
    const s = await res.json();
    if (s?.profile) showAutonomyProfile(s.profile);
  } catch {} finally {
    if (select) select.disabled = false;
  }
});

// Self-modify mode removed — platform files always protected

