// ── Chat: the security-block notice, and its "Declassify & retry" button ──
//
// A blocked tool result whose block is the security kernel's or the session
// taint's gets a NOTICE on the assistant row itself — outside the collapsible
// "Agent activity" group, beside the approvals — because a control inside a
// collapsed group is a control nobody sees (2026-09-27: the model told the
// user to click a card that was folded away, then lost on reload). The notice
// says which rule fired and what ends the block; the button appears only when
// the block is a session taint the user can clear (metadata.clearable). The
// CLICK is the deliberate, attributed authorization: the server writes the
// tamper-evident declassify audit event (routes/security.ts), and on success a
// retry message is auto-sent so the agent resumes without the user
// hand-typing anything.
//
// External deps (runtime globals): esc (shared.js), apiPost (shared-api.js),
// window.sendMessage (chat-send.js).

/**
 * Is this blocked tool result one the USER can clear themselves?
 *
 * The policy layer decides and says so (`metadata.clearable`), set wherever a
 * blocker's recovery text names this button — see EgressBlocker.clearable.
 * The layer-name list is a legacy fallback for cards rebuilt from stored events
 * that predate the flag, and must never be the primary test: a run-rule
 * taint refusal is nested inside "egress-aggregate", which
 * matched nothing, so the card silently never rendered for the block class that
 * most needed it (2026-09-18).
 */
const LEGACY_TAINT_LAYERS = ['data-lineage', 'tainted-shell'];

/** The layer that judges a call by its run. 'arikernel' is its name in chats
 *  stored before 2026-12-30. */
const RUN_RULE_LAYERS = ['run-rules', 'arikernel'];

/**
 * Is this block a web-access refusal the USER can lift by allowing the site or
 * the device on their network? The policy layer says so (`metadata.clearable === 'allow-host'`) and
 * names the host; the button below posts that host to the allowlist.
 */
const CLOUD_METADATA_ADDRESS = '169.254.169.254';

function isAllowHostBlock(metadata) {
  const md = metadata || {};
  return md.clearable === 'allow-host' && typeof md.host === 'string' && md.host !== '';
}

/**
 * A refused port on this PC (a server LAX did not start: one the agent opened
 * in its own window, or one the user runs) the USER can allow as a local
 * service (`metadata.clearable === 'allow-local-port'`, with the port).
 */
function isAllowLocalPortBlock(metadata) {
  const md = metadata || {};
  return md.clearable === 'allow-local-port' && /^\d{1,5}$/.test(String(md.port || ''));
}

/**
 * Is this a result the threat monitor withheld that the USER can let through?
 * The policy layer says so (`metadata.clearable === 'threat-consent'`); the
 * button sends the same `/approve` a person could type, so one server path
 * grants the consent and wakes the agent to retry.
 */
function isThreatConsentBlock(metadata) {
  return ((metadata || {}).clearable) === 'threat-consent';
}

function isDeclassifiable(metadata) {
  const md = metadata || {};
  if (md.clearable === 'declassify') return true;
  // A withheld output (sensitive-read-taint.ts redactionStub) is layer
  // "data-lineage" too, but it taints nothing and blocks nothing: drawn as a
  // quarantine, it showed a red card whose Declassify cleared 0 entries
  // (2026-11-30, a `cp` of an app's .env).
  if (md.redacted === true) return false;
  if (LEGACY_TAINT_LAYERS.includes(md.layer)) return true;
  return Array.isArray(md.layers) && md.layers.some(l => LEGACY_TAINT_LAYERS.includes(l));
}

/**
 * Does this tool result warrant the notice at all? Every run-rule block does —
 * clearable or not — and so does the re-surfaced control show_unblock_control
 * emits (layer "quarantine-notice"). A host-allowlist or canary block is a
 * plain blocked card: the model's own recovery text covers it.
 */
function isKernelBlockNotice(metadata) {
  const md = metadata || {};
  if (isDeclassifiable(md) || isAllowHostBlock(md) || isAllowLocalPortBlock(md) || isThreatConsentBlock(md)) return true;
  if (RUN_RULE_LAYERS.includes(md.layer) || md.layer === 'quarantine-notice') return true;
  if (Array.isArray(md.layers) && md.layers.some(l => RUN_RULE_LAYERS.includes(l))) return true;
  return !!md.quarantine;
}

/**
 * The block a row's notice is drawn for: its latest, while it still stands.
 * A call that went through after it means the agent moved past the block (it
 * was cleared and retried, or worked around), so the row shows no notice: drawn
 * from the saved events on every render, a cleared block's card stayed above
 * the task list for the rest of the turn (2026-11-30).
 */
function standingBlockEnd(toolEvents) {
  const ends = (toolEvents || []).filter(t => t && t.type === 'end');
  let i = ends.length - 1;
  while (i >= 0 && !isKernelBlockNotice(ends[i].metadata)) {
    if (ends[i].status !== 'blocked') return null;
    i--;
  }
  if (i < 0 || clearedBlocks.has(blockKey(ends[i]))) return null;
  return ends[i];
}

/** Blocks the user cleared from their card on this page. Until the retry's
 *  first call lands, the cleared block is still the row's latest event, and
 *  each re-render would draw its card again. */
const clearedBlocks = new Set();
function blockKey(endEvt) {
  return endEvt && endEvt.toolCallId ? String(endEvt.toolCallId) : '';
}
function markBlockCleared(card) {
  const key = card && card.dataset ? card.dataset.blockKey : '';
  if (key) clearedBlocks.add(key);
  if (card && card.remove) card.remove();
}

/**
 * The notice element for one blocked (or re-surfaced) tool end event. Placed
 * by chat-render-artifacts.js on the assistant row, never inside the activity
 * group. The button is appended only for a clearable block; a run-rule
 * quarantine says so and that it ends with the turn.
 */
function renderKernelBlockNotice(endEvt, sessionId) {
  const md = (endEvt && endEvt.metadata) || {};
  const q = md.quarantine || null;
  const rule = md.rule || (q && q.rule) || '';
  const el = document.createElement('div');
  el.className = 'kernel-block-notice';
  if (blockKey(endEvt)) el.dataset.blockKey = blockKey(endEvt);
  if (rule) el.setAttribute('data-rule', String(rule));
  let text;
  if (isAllowHostBlock(md) && md.host === CLOUD_METADATA_ADDRESS) {
    text = 'Web access: ' + md.host + ' is the cloud metadata address. On a cloud server it hands out the machine’s credentials; '
      + 'on a home or office network nothing answers there. Allow it only if LAX runs on a cloud server and the agent should have them.';
  } else if (isAllowHostBlock(md)) {
    text = 'Web access: ' + md.host + ' is not on your allowed sites and devices, so the call was refused. '
      + 'Allowing it adds it to Settings → Security → Web access and the agent retries.';
  } else if (isAllowLocalPortBlock(md)) {
    text = 'Port ' + md.port + ' on this PC runs a server Local Agent X did not start, so the call was refused. '
      + 'Allow it if it is yours: it joins your local services in Settings → Security and the agent retries.';
  } else if (isThreatConsentBlock(md)) {
    text = 'The threat monitor withheld the result of ' + ((endEvt && endEvt.name) || 'a call')
      + ' (it had already run). If this is what you asked for, approve it: the agent retries, and the same kind of call is let through for 30 minutes.';
  } else if (isDeclassifiable(md)) {
    text = 'Security block: this session is quarantined by a sensitive read, so outbound calls that could carry that data are refused'
      + (rule ? ' (rule ' + rule + ')' : '') + '. Clearing it is your call.';
  } else if (q && q.trigger === 'behavioral_rule') {
    // One call refused by a run rule; the turn goes on.
    const call = endEvt && endEvt.name && md.layer !== 'quarantine-notice' ? ' refused ' + endEvt.name : ' refused a call';
    const standing = typeof q.threshold === 'number'
      ? ' Refusal ' + q.deniedActions + ' of ' + q.threshold + ' before the turn is paused.' : '';
    text = 'Security block: rule ' + rule + call + (q.reason ? ' (' + q.reason + ')' : '')
      + '. Only that call was refused; the turn continues.' + standing;
  } else {
    const why = rule ? ' — rule ' + rule + (q && q.reason ? ': ' + q.reason : '') : '';
    // A re-surfaced notice (show_unblock_control) describes the state; a
    // block names the call it refused.
    const refused = md.layer === 'quarantine-notice' || !(endEvt && endEvt.name)
      ? '' : ' It refused ' + endEvt.name + ';';
    text = 'Security block: this turn was paused' + why + '.' + refused
      + ' there is nothing to click. The block ends with this turn — your next message starts clean.';
  }
  el.innerHTML = '<span class="kernel-block-text">' + esc(text) + '</span>';
  if (isAllowHostBlock(md)) appendAllowHostAction(el, md.host);
  else if (isAllowLocalPortBlock(md)) appendAllowLocalPortAction(el, String(md.port));
  else if (isDeclassifiable(md)) appendDeclassifyAction(el, sessionId);
  else if (isThreatConsentBlock(md)) appendThreatConsentAction(el);
  return el;
}

function appendDeclassifyAction(card, sessionId) {
  if (!card || !sessionId || card.querySelector('.declassify-action')) return;
  const el = document.createElement('div');
  el.className = 'tool-chip declassify-action';
  el.style.cssText = 'display:flex;align-items:center;gap:.5rem;margin-top:.4rem;padding:.3rem .55rem;border:1px solid var(--border,#3a3a3a);border-radius:.4rem;background:rgba(255,255,255,.02);font-size:.72rem;color:var(--muted,#888)';
  el.innerHTML = '<span class="chip-label" style="font-weight:600;color:var(--text,#ddd)">Session quarantined by a sensitive read</span><span style="flex:1"></span>';
  const btn = document.createElement('button');
  btn.className = 'chip-action';
  btn.textContent = '🔓 Declassify & retry';
  btn.style.cssText = 'padding:.15rem .5rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;background:transparent;color:inherit;font:inherit;cursor:pointer';
  btn.addEventListener('click', () => {
    btn.disabled = true; btn.textContent = '…';
    apiPost('/api/security/declassify', { sessionId, reason: 'User clicked Declassify & retry on a taint-blocked tool card' }).then(j => {
      if (!j || j.ok !== true) throw new Error(j && j.error ? j.error : 'declassify failed');
      // cleared === 0: the taint this card was drawn for is already gone (a
      // server restart drops it, or it was declassified once already). Say so
      // rather than claim a release that did not happen; the retry still goes.
      const stale = j.cleared === 0;
      btn.textContent = stale ? '✓ Already clear' : '✓ Declassified';
      const input = document.getElementById('msg-input');
      if (input && typeof window.sendMessage === 'function') {
        input.value = stale
          ? 'The session quarantine is already clear. Retry the step that was blocked.'
          : 'I cleared the session quarantine (declassified). Retry the step that was blocked.';
        window.sendMessage({ fromApp: true });
      }
      markBlockCleared(card);
    }).catch(() => { btn.textContent = '✗ Failed — restart the session'; btn.disabled = false; });
  });
  el.appendChild(btn);
  card.appendChild(el);
}

function appendAllowHostAction(card, host) {
  if (!card || !host || card.querySelector('.allow-host-action')) return;
  const el = document.createElement('div');
  el.className = 'tool-chip allow-host-action';
  el.style.cssText = 'display:flex;align-items:center;gap:.5rem;margin-top:.4rem;padding:.3rem .55rem;border:1px solid var(--border,#3a3a3a);border-radius:.4rem;background:rgba(255,255,255,.02);font-size:.72rem;color:var(--muted,#888)';
  const label = document.createElement('span');
  label.className = 'chip-label';
  label.style.cssText = 'font-weight:600;color:var(--text,#ddd)';
  label.textContent = 'Site not allowed: ' + host;
  const spacer = document.createElement('span');
  spacer.style.flex = '1';
  const btn = document.createElement('button');
  btn.className = 'chip-action';
  btn.textContent = 'Allow ' + host + ' & retry';
  btn.style.cssText = 'padding:.15rem .5rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;background:transparent;color:inherit;font:inherit;cursor:pointer';
  btn.addEventListener('click', () => {
    btn.disabled = true; btn.textContent = '…';
    apiPost('/api/security/egress', { allow: host }).then(j => {
      if (!j || j.ok !== true) throw new Error(j && j.error ? j.error : 'allow failed');
      btn.textContent = '✓ Allowed';
      const input = document.getElementById('msg-input');
      if (input && typeof window.sendMessage === 'function') {
        input.value = 'I allowed ' + host + ' for web access. Retry the step that was blocked.';
        window.sendMessage({ fromApp: true });
      }
      markBlockCleared(card);
    }).catch(() => { btn.textContent = '✗ Failed — allow it in Settings → Security → Web access'; btn.disabled = false; });
  });
  el.appendChild(label);
  el.appendChild(spacer);
  el.appendChild(btn);
  card.appendChild(el);
}

function appendAllowLocalPortAction(card, port) {
  if (!card || !port || card.querySelector('.allow-local-port-action')) return;
  const btn = document.createElement('button');
  btn.className = 'chip-action allow-local-port-action';
  btn.textContent = 'Allow port ' + port + ' & retry';
  btn.style.cssText = 'margin-top:.4rem;padding:.2rem .6rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;background:transparent;color:inherit;font:inherit;cursor:pointer';
  btn.addEventListener('click', () => {
    btn.disabled = true; btn.textContent = '…';
    apiPost('/api/security/egress', { allowLocalPort: port }).then(j => {
      if (!j || j.ok !== true) throw new Error(j && j.error ? j.error : 'allow failed');
      btn.textContent = '✓ Allowed';
      const input = document.getElementById('msg-input');
      if (input && typeof window.sendMessage === 'function') {
        input.value = 'I allowed port ' + port + ' on this PC as a local service. Retry the step that was blocked.';
        window.sendMessage({ fromApp: true });
      }
      markBlockCleared(card);
    }).catch(() => { btn.textContent = '✗ Failed — add the port in Settings → Security'; btn.disabled = false; });
  });
  card.appendChild(btn);
}

function appendThreatConsentAction(card) {
  if (!card || card.querySelector('.threat-consent-action')) return;
  const btn = document.createElement('button');
  btn.className = 'chip-action threat-consent-action';
  btn.textContent = 'Approve & retry';
  btn.style.cssText = 'margin-top:.4rem;padding:.2rem .6rem;border:1px solid var(--border,#3a3a3a);border-radius:.3rem;background:transparent;color:inherit;font:inherit;cursor:pointer';
  btn.addEventListener('click', () => {
    const input = document.getElementById('msg-input');
    if (!input || typeof window.sendMessage !== 'function') return;
    btn.disabled = true; btn.textContent = '✓ Approved';
    input.value = '/approve Approved with the button';
    window.sendMessage({ fromApp: true });
    markBlockCleared(card);
  });
  card.appendChild(btn);
}
