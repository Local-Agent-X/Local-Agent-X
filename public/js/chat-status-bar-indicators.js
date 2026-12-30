// ── Chat: Status Bar indicators (context bar + clone probes) ──
//
// Sibling to chat-status-bar.js, carrying the read-only/indicator side of the
// bottom bar: the context-usage progress bar above the composer and the
// voice-clone tier/clone probe that feeds the voice picker. Split out of
// chat-status-bar.js, which keeps the pickers. Classic browser
// script — these symbols stay top-level globals shared with chat-status-bar.js.
//
// External deps (runtime callbacks, all original-file-or-shared globals; this
// file is safe to load BEFORE chat-status-bar.js because every reference below
// lives inside a function body, never at load time):
//   - apiFetch                            (shared.js)
//   - showChatContext is called where the chat on screen changes
//                                         (app-sidebar-actions.js, chat-ws-handler-misc.js)
//   - updateStatusBar                     (chat-status-bar.js — runtime callback)

// ── Context usage indicator ──
//
// Two places read the latest status:
//   - this file's `updateContextBar` (the progress bar above the composer)
//   - `updateStatusBar` in chat-status-bar.js (the ✏️ token chip in the bottom bar)
//
// They MUST read the same source of truth. Until this fix they didn't:
// updateContextBar mutated a module-local `lastContextStatus`, while the
// status-bar chip read `window.lastContextStatus` (initialized null in
// chat-uploads.js and never written). Result: the bar was driven only by
// transient updates and the chip was always blank/zero. Mirror to window
// so both paths see fresh data.
var _contextBarChat = null;

/** The chat on screen changed: its last reading, from the server, which keeps
 *  it over a restart. Until it comes, and with none, the bar is hidden: the
 *  last chat's reading is not this one's. */
async function showChatContext(chat) {
  const id = chat ? chat.id : null;
  if (id === _contextBarChat && window.lastContextStatus) return;
  _contextBarChat = id;
  window.lastContextStatus = null;
  updateContextBar();
  // A new chat has none. One the list knows by name only has not been read yet.
  if (!chat || (!chat._needsHydrate && !(chat.messages || []).length)) return;
  const compactedAt = chat.compactedAt;
  let data = null;
  try {
    const res = await apiFetch('/api/sessions/' + encodeURIComponent(id) + '/context');
    if (res.ok) data = await res.json();
  } catch (e) { /* no reading: the bar stays hidden */ }
  // A turn's own reading, a compact or another chat came first.
  if (!data || !data.known || _contextBarChat !== id || window.lastContextStatus || chat.compactedAt !== compactedAt) return;
  updateContextBar(data);
}

function updateContextBar(event) {
  if (event) window.lastContextStatus = event;
  const data = window.lastContextStatus;

  let bar = document.getElementById('context-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'context-bar';
    bar.style.cssText = 'display:none;max-width:var(--chat-column,800px);margin:0 auto 8px;width:100%;padding:0 14px';
    const inputArea = document.getElementById('input-area');
    if (inputArea) inputArea.insertBefore(bar, inputArea.firstChild);
  }

  // No data yet → hide the bar instead of showing a fake "0K / 128K" reading
  // that users (correctly) interpret as "context is empty." A blank bar is
  // honest about "no measurement yet"; a zeroed bar lies.
  if (!data) {
    bar.style.display = 'none';
    return;
  }

  bar.style.display = 'block';

  // Color by the server's level: it knows where this chat compacts (the
  // token line binds on a large window long before its percentage does).
  let color = 'var(--accent)';      // green
  if (data.level === 'critical' || data.level === 'emergency') color = 'var(--danger)';
  else if (data.level === 'compact') color = 'var(--warn)';
  else if (data.level === 'warning') color = '#88aaff';
  // Past the warning line every message re-sends this much: say so, and offer
  // a fresh chat that starts from a summary (POST /api/compact/continue).
  const expensive = !data.stale && data.level && data.level !== 'ok';

  const compactedNote = data.compacted ? ' <span style="color:var(--accent)">(compacted)</span>' : '';
  const tokensK = (data.usedTokens / 1000).toFixed(0);
  // After a manual compact the old reading no longer holds and the new size is
  // only known from the next request, so say that instead of a stale number.
  const reading = data.stale ? 'measured on your next message' : `${data.percentage}% context`;
  // The running turn has already read the chat and will save it, so the server
  // refuses a compact mid-turn; the button says so up front.
  const turnRunning = typeof activeChat !== 'undefined' && activeChat && typeof ChatStreamStore !== 'undefined'
    && ChatStreamStore.isStreaming(activeChat.id);
  const maxK = (data.maxTokens / 1000).toFixed(0);

  bar.innerHTML = `
    <div style="display:flex;align-items:center;gap:10px;font-family:var(--mono);font-size:.68rem">
      <div style="flex:1;height:4px;background:var(--border);border-radius:2px;overflow:hidden">
        <div style="height:100%;width:${Math.min(data.percentage, 100)}%;background:${color};border-radius:2px;transition:width .3s"></div>
      </div>
      <button type="button" class="ctx-reading" onclick="window.laxOverview && window.laxOverview.showContext()" title="What the context is spent on" style="color:${color};white-space:nowrap">${reading}${compactedNote}</button>
      <span style="color:var(--muted);white-space:nowrap">${data.stale ? '?' : tokensK}K / ${maxK}K</span>
      <button class="ctx-action" onclick="compactChat()" ${turnRunning ? 'disabled' : ''} title="${turnRunning ? 'Compact is available when the current turn finishes' : 'Send the agent a summary of the older messages from now on, to free context. Every message stays in this chat.'}" aria-label="Compact context now">Compact</button>
      ${expensive ? `<button class="ctx-action" onclick="continueInNewChat()" ${turnRunning ? 'disabled' : ''} title="Each message in this chat re-sends about ${tokensK}K tokens. Start a new chat that begins with a summary of this one; this chat stays as it is." aria-label="Continue in a new chat with a summary">New chat with summary</button>` : ''}
    </div>
    ${expensive ? `<div class="ctx-cost-note" style="font-family:var(--mono);font-size:.66rem;color:var(--muted);margin-top:4px">This chat is long: each message re-sends about ${tokensK}K tokens. A new chat with a summary costs far less per message.</div>` : ''}
  `;
}

async function refreshClonedVoices() {
  try {
    const tierRes = await apiFetch('/api/voices/tier');
    const tier = await tierRes.json();
    window._voxTierReady = !!(tier.voxcpm && tier.voxcpm.ready);
    window._studioTierReady = !!(tier.chatterbox && tier.chatterbox.ready) || window._voxTierReady;
    // VoxCPM clones (primary zero-shot engine)
    if (window._voxTierReady) {
      const r = await apiFetch('/api/voices/voxcpm');
      if (r.ok) {
        const data = await r.json();
        window._voxcpmVoices = Array.isArray(data?.clones) ? data.clones : [];
      }
    } else {
      window._voxcpmVoices = [];
    }
    // Chatterbox clones (backup zero-shot engine)
    if (tier.chatterbox && tier.chatterbox.ready) {
      const r = await apiFetch('/api/voices/chatterbox');
      if (r.ok) {
        const data = await r.json();
        window._chatterboxVoices = Array.isArray(data?.clones) ? data.clones : [];
      }
    } else {
      window._chatterboxVoices = [];
    }
    if (typeof updateStatusBar === 'function') updateStatusBar();
  } catch (e) {
    console.warn('[voice] tier/clones probe failed:', e.message);
  }
}
