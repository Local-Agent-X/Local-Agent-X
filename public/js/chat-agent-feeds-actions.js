// ── Agent Feeds — card control handlers ──
// Pause / Resume / Redirect / Cancel / Stay-inline / Dismiss. All wired
// through window.sendChatWsControl (chat.js) when the chat WS is open;
// falls back to HTTP for redirects. UI-state updates go through
// updateAgentFeed / removeAgentFeed defined in chat-agent-feeds.js.

function onAgentRedirect(agentId) {
  var input = document.getElementById('agent-redirect-' + agentId);
  if (!input) return;
  var isVisible = input.classList.contains('visible');
  input.classList.toggle('visible');
  if (!isVisible) input.focus();
}

// Returns true only if the instruction was handed to a transport. A finished
// op can't receive one: opRedirect answers "not running", so accepting the
// text and clearing the box would render a delivery that never happened.
function sendAgentRedirect(agentId, instruction) {
  if (!instruction || !instruction.trim()) return false;

  var card = document.getElementById('agent-card-' + agentId);
  if (card && card.getAttribute('data-terminal') === '1') {
    notifyRedirectFailed(agentId, 'that worker has already finished');
    return false;
  }

  var payload = { type: 'agent-redirect', agentId: agentId, instruction: instruction.trim() };
  if (typeof window.sendChatWsControl === 'function' && window.sendChatWsControl(payload)) return true;
  // Fallback: direct HTTP redirect when the chat WS isn't open
  fetch(API + '/api/agents/' + agentId + '/redirect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AUTH_TOKEN },
    body: JSON.stringify({ instruction: instruction.trim() })
  }).then(function(r) {
    if (!r.ok) notifyRedirectFailed(agentId, 'server returned ' + r.status);
  }).catch(function(e) {
    notifyRedirectFailed(agentId, (e && e.message) || 'network error');
  });
  return true;
}

function notifyRedirectFailed(agentId, why) {
  var text = 'Redirect not delivered — ' + why + '.';
  if (typeof addNotification === 'function') addNotification(text, 'error');
  else console.warn('[agent-redirect] ' + agentId + ': ' + text);
}

function onAgentPause(agentId) {
  // Backend route by id prefix: op_* → worker pool; agent-* → legacy Handler.
  // UI flips to "paused" either way so the button toggles to Resume.
  if (typeof window.sendChatWsControl === 'function') {
    window.sendChatWsControl({ type: 'agent-control', agentId: agentId, action: 'pause' });
  }
  // Status MUST be exactly 'paused' so renderAgentCard's isPaused check
  // swaps the button to Resume.
  updateAgentFeed(agentId, { status: 'paused' });
}

function onAgentResume(agentId) {
  if (typeof window.sendChatWsControl === 'function') {
    window.sendChatWsControl({ type: 'agent-control', agentId: agentId, action: 'resume' });
  }
  updateAgentFeed(agentId, { status: 'working' });
}

function onAgentCancel(agentId) {
  if (typeof window.sendChatWsControl === 'function') {
    window.sendChatWsControl({ type: 'agent-control', agentId: agentId, action: 'cancel' });
  }
  // Mark as cancelled and remove. Backend (chat-ws.ts) routes by id prefix:
  // op_* → killOp (real worker subprocess kill); agent-* → legacy Handler.
  updateAgentFeed(agentId, { status: 'cancelled' });
  setTimeout(function() { removeAgentFeed(agentId); }, 1500);
}

// User clicked "Stay inline" — POST to /api/auto-delegate/override which
// kills the op + tags the decision as a user-correction (training signal)
// + returns the original message so we can re-submit with /discuss prefix.
async function onAgentStayInline(agentId) {
  try {
    const r = await apiPost('/api/auto-delegate/override', { opId: agentId });
    const data = await r.json();
    updateAgentFeed(agentId, { status: 'overridden — re-asking inline' });
    setTimeout(function() { removeAgentFeed(agentId); }, 1500);
    if (data && data.message) {
      const ta = document.getElementById('msg-input');
      if (ta) {
        ta.value = '/discuss ' + data.message;
        try { sendMessage({ fromApp: true }); } catch (e) { console.warn('[stay-inline] resubmit failed:', e); }
      }
    } else {
      console.info('[stay-inline] no message to resubmit (op was not auto-delegated)');
    }
  } catch (e) {
    console.warn('[stay-inline] override failed:', e);
  }
}

// Undo a code worker's merge, or redo the undo (runMergeStepUI,
// settings-rollback.js, names it and asks once); the card's control swaps.
async function onAgentMergeStep(agentId) {
  var action = await runMergeStepUI(agentId);
  if (!action) return;
  updateAgentFeed(agentId, { mergeUndo: action === 'undo' ? 'redo' : 'undo', output: '\n[' + (action === 'undo' ? 'Merge undone' : 'Merge redone') + ']' });
}

function onAgentDismiss(agentId) {
  // Pure UI hide — does NOT cancel/kill the underlying op. Use Cancel
  // (X-shaped circle) to actually kill the worker.
  removeAgentFeed(agentId);
}

// ── Delegated DOM handlers ── Everything below resolves its callees
// (toggleAgentFeeds, toggleAgentRowDetail, sendAgentRedirect) at event time
// via the classic-script global environment, so load order vs the core file
// doesn't matter.

// Inline agent-card click → open the panel and scroll the matching card into
// view. Delegated, since sanitizeHtml() strips inline on*= handlers from the
// inline card markup. The id rides in data-agent-id (set in
// renderAgentCard_inline) and is read back from dataset here.
document.addEventListener('click', function(e) {
  var card = e.target.closest ? e.target.closest('.agent-inline-card') : null;
  if (!card) return;
  toggleAgentFeeds();
  var id = card.dataset.agentId;
  if (!id) return;
  var target = document.getElementById('agent-card-' + id);
  if (target) target.scrollIntoView({ behavior: 'smooth' });
});

// Worker-card controls are delegated so the markup carries no inline on*=
// handlers — the id rides in data-agent-id rather than being interpolated into
// a handler's JS string (which an entity-encoded id could break out of).
document.addEventListener('click', function(e) {
  if (!e.target.closest) return;
  var btn = e.target.closest('[data-agent-action]');
  if (btn) {
    var id = btn.dataset.agentId;
    switch (btn.dataset.agentAction) {
      case 'resume': onAgentResume(id); break;
      case 'pause': onAgentPause(id); break;
      case 'redirect': onAgentRedirect(id); break;
      case 'stayinline': onAgentStayInline(id); break;
      case 'cancel': onAgentCancel(id); break;
      case 'dismiss': onAgentDismiss(id); break;
      case 'merge-step': onAgentMergeStep(id); break;
      case 'clear-finished': clearFinishedAgentFeeds(); break;
    }
    return;
  }
  // Jobs layout: a row, a task card or a job head opens its detail in place;
  // phase, Ambient and Finished heads fold their section.
  var more = e.target.closest('[data-prompt-toggle]');
  if (more) {
    var prompt = more.parentElement;
    var full = prompt.classList.toggle('full');
    more.textContent = full ? 'Show less' : 'Show more';
    return;
  }
  var rowEl = e.target.closest('[data-agent-row]');
  if (rowEl) { toggleAgentRowDetail(rowEl.getAttribute('data-agent-row')); return; }
  var phaseEl = e.target.closest('[data-phase-toggle]');
  if (phaseEl) { toggleAgentPhase(phaseEl.getAttribute('data-phase-toggle')); return; }
  if (e.target.closest('[data-ambient-toggle]')) { toggleAgentAmbient(); return; }
  if (e.target.closest('[data-finished-toggle]')) { toggleAgentFinished(); return; }
  var toggle = e.target.closest('[data-agent-toggle="tools"]');
  if (toggle) {
    var group = toggle.parentElement;
    var body = group.querySelector('.worker-tools-body');
    var open = group.classList.toggle('open');
    if (body) body.style.display = open ? 'block' : 'none';
    var chev = toggle.querySelector('.worker-tools-chevron');
    if (chev) chev.textContent = open ? '▼' : '▶';
  }
});
document.addEventListener('keydown', function(e) {
  if (e.key !== 'Enter' || !e.target.closest) return;
  var input = e.target.closest('[data-agent-redirect]');
  if (!input) return;
  // Keep the text on failure. Clearing it discards what the user typed AND
  // reads as confirmation the worker received it.
  if (!sendAgentRedirect(input.dataset.agentRedirect, input.value)) return;
  input.value = '';
  input.classList.remove('visible');
});
