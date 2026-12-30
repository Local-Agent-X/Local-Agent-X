// ── Chat: Uploads + Drag/drop + Paste + Keyboard shortcuts ──
//
// Everything that puts files into pendingUploads:
//   - file picker   (triggerUpload, handleFileUpload)
//   - drag & drop   (initDragDrop)
//   - clipboard paste (paste handler)
// Plus the small keyboard shortcut bindings that were sandwiched in here.
//
// Extracted from chat.js.
//
// External deps from chat.js / shared.js:
//   - apiFetch, esc, AUTH_TOKEN  (shared.js)
//   - pendingUploads             (chat.js — closure-bound at call time)
//   - sendMessage                (chat-send.js — auto-window)
//   - activeChat                 (app-state.js)
//   - retryMessage, showRetryError (chat.js — auto-window)
//   - isVoiceModeActive, stopVoiceMode, stopSpeaking (chat-voice.js)
//   - openGlobalSearch, closeGlobalSearch (chat-extras.js)

// ── Upload ──
// ── Retry with error hints ──
function showRetryError(el, originalMessage, errorMsg) {
  let hint = 'Check your internet connection and try again.';
  if (errorMsg.includes('timeout') || errorMsg.includes('Timeout')) hint = 'The server took too long to respond. It may be processing a heavy task — try again in a moment.';
  else if (errorMsg.includes('Failed to fetch') || errorMsg.includes('network')) hint = 'Could not reach the server. Make sure Local Agent X is running.';
  else if (errorMsg.includes('401') || errorMsg.includes('Unauthorized')) hint = 'Authentication failed. Try refreshing the page.';
  else if (errorMsg.includes('429')) hint = 'Too many requests. Wait a moment and try again.';
  else if (errorMsg.includes('500') || errorMsg.includes('Internal')) hint = 'Server error. Check the server logs for details.';

  el.innerHTML = `<div class="error-retry">
    <div style="color:var(--danger);font-size:.82rem;margin-bottom:6px">Something went wrong</div>
    <div style="color:var(--muted);font-size:.75rem;margin-bottom:${errorMsg ? 4 : 12}px">${esc(hint)}</div>
    ${errorMsg ? `<div style="color:var(--muted);font-size:.7rem;font-family:var(--mono);margin-bottom:12px;overflow-wrap:anywhere">${esc(String(errorMsg).slice(0, 500))}</div>` : ''}
    <button class="action-btn primary" style="font-size:.75rem;padding:6px 16px">Retry</button>
  </div>`;
  // Wire retry via a listener, not an inline onclick: originalMessage stays a
  // closure variable and is never interpolated into HTML, so there is no
  // string-in-attribute injection vector (the old onclick was XSS-prone).
  const opts = _resendOpts(originalMessage);
  const retryBtn = el.querySelector('.error-retry button');
  if (retryBtn) retryBtn.addEventListener('click', () => retryMessage(originalMessage, opts));
}

// What sending the open chat's newest message with this text again must say of
// whose words it holds, as its row has it (chat-send.js).
function _resendOpts(text) {
  const rows = (activeChat && activeChat.messages) || [];
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].role === 'user' && rows[i].content === text) {
      if (rows[i]._composedByApp) return { fromApp: true };
      return rows[i]._typedParts ? { typedParts: rows[i]._typedParts } : undefined;
    }
  }
  return undefined;
}

function retryMessage(text, opts) {
  const input = document.getElementById('msg-input');
  if (input) { input.value = text; }
  sendMessage(opts);
}

// ── Text the page writes into a message ──
// Words the server reads as a mark: a paste, content from outside, the app's own
// notes (src/session/typed-parts.ts, src/harness-text.ts, src/injection-patterns.ts). A file's name or a
// preview's error can hold them, and would then hide what the user typed beside
// it. test/page-names-typed-parts.test.ts holds this list to the server's.
const _MARK_TAGS = /<(?=\/?(?:pasted_content|search_results|system-reminder)\b)/gi;
const _MARK_NOTES = new RegExp('\\[(?=(?:' + [
  'tool result', 'earlier tool result elided', 'HARNESS NOTE', 'END HARNESS NOTE', 'SITUATIONAL CONTEXT', 'END CONTEXT',
  'From the app, not from the user', 'automatic check', 'mid-turn user message', 'REPEATED CALL', 'The previous assistant turn ended',
  'Previous turn was interrupted', 'No result was recorded', 'Not run: this', 'Screenshot left out', 'App record, not from the user',
  'COMPACTED CONTEXT', 'Earlier in this conversation', 'RECALLED CONTEXT', 'END RECALLED CONTEXT', 're-fetched', 'This reply degenerated', 'values masked',
  'The owner can undo this merge', "The run's record", "The user's message ends in a question mark",
  'Self-check', 'MARKER_SANITIZED',
].join('|') + '))', 'gi');

// `text`, which the page wrote around what the user typed, with such marks broken
// by a space so they mark nothing. Every sender passes what it writes through here.
function pageWrittenText(text) {
  return text
    .replace(/EXTERNAL_UNTRUSTED_CONTENT/gi, 'EXTERNAL UNTRUSTED CONTENT')
    .replace(/INJECTION WARNING/gi, 'INJECTION  WARNING')
    .replace(/INSTRUCTION: (?=The text below)/g, 'INSTRUCTION - ')
    .replace(/(you|stop) (?=have called|searching and produce)/gi, '$1  ')
    .replace(_MARK_TAGS, '< ')
    .replace(_MARK_NOTES, '[ ');
}

// ── Multi-surface upload context registry ──
// Each chat surface (main chat, IDE chat) registers a context here. All upload
// functions below take an optional ctxKey ('main' | 'ide') and resolve the
// DOM ids + the pendingUploads array via the context. Default 'main' keeps
// existing HTML onclick="triggerUpload()" call sites working unchanged.
window.__uploadContexts = window.__uploadContexts || {};
window.__uploadContexts.main = {
  fileInputId: 'file-input',
  previewsId: 'upload-previews',
  // Lazy getter — `pendingUploads` is declared in chat.js which loads after
  // this file; the binding only needs to resolve at call time.
  getState: () => pendingUploads,
  setState: (arr) => { pendingUploads = arr; },
};
function __uploadCtx(ctxKey) { return window.__uploadContexts[ctxKey || 'main'] || window.__uploadContexts.main; }
function __uploadState(ctxKey) { return __uploadCtx(ctxKey).getState() || []; }

function triggerUpload(ctxKey) {
  const input = document.getElementById(__uploadCtx(ctxKey).fileInputId);
  if (!input) return;
  // Picking the files the input already holds fires no change event, so it is
  // emptied before the picker opens. Not after the pick: a browser upload onto
  // this page reads the input back to confirm the files landed.
  input.value = '';
  input.click();
}
function handleFileUpload(event, ctxKey) {
  addFilesToUpload(Array.from(event.target.files || []), ctxKey);
}

function renderUploadPreviews(ctxKey) {
  const key = ctxKey || 'main';
  const ctx = __uploadCtx(key);
  const bar = document.getElementById(ctx.previewsId);
  if (!bar) return;
  const list = __uploadState(key);
  if (list.length === 0) { bar.classList.remove('has-items'); bar.innerHTML = ''; return; }
  bar.classList.add('has-items');
  bar.innerHTML = list.map((f, i) => {
    if (f.dataUrl) {
      return `<div style="position:relative;width:140px;height:110px;border-radius:10px;overflow:hidden;background:#111;border:1px solid var(--border);cursor:pointer;flex-shrink:0" onclick="previewImage('${i}','${key}')">
        <img src="${f.dataUrl}" style="width:100%;height:100%;object-fit:cover"/>
        <button onclick="event.stopPropagation();removeUpload(${i},'${key}')" style="position:absolute;top:5px;right:5px;width:22px;height:22px;border-radius:50%;background:rgba(0,0,0,.65);border:none;color:#fff;font-size:13px;cursor:pointer;display:flex;align-items:center;justify-content:center;backdrop-filter:blur(4px)">&times;</button>
      </div>`;
    }
    return `<div style="position:relative;display:flex;align-items:center;gap:10px;padding:10px 14px;background:var(--surface);border:1px solid var(--border);border-radius:10px;flex-shrink:0;min-width:180px">
      <div style="width:36px;height:36px;border-radius:8px;background:#1a1a30;display:flex;align-items:center;justify-content:center;font-size:1.1rem;flex-shrink:0">&#128196;</div>
      <div style="min-width:0"><div style="font-size:.78rem;color:var(--text);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:140px">${esc(f.name)}</div><div style="font-size:.65rem;color:var(--muted)">${f.type || 'File'}</div></div>
      <button onclick="removeUpload(${i},'${key}')" style="position:absolute;top:5px;right:5px;width:20px;height:20px;border-radius:50%;background:rgba(0,0,0,.65);border:none;color:#fff;font-size:12px;cursor:pointer;display:flex;align-items:center;justify-content:center">&times;</button>
    </div>`;
  }).join('');
}

// Voice mode + Dictate mode + Browser TTS moved to /js/chat-voice.js


// ── Keyboard shortcuts ──
document.addEventListener('keydown', e => {
  if (e.code === 'Escape') { if (isVoiceModeActive()) stopVoiceMode(); else stopSpeaking(); }
});

// Auto-resize textarea: grows with content up to 10 lines (216px — keep in
// sync with #msg-input's max-height in app.css), then the textarea scrolls.
// Named so a programmatic change (a recalled message, a chat's restored
// draft) can size the box without sending an input event: autosizeMsgInput.call(box).
function autosizeMsgInput() { this.style.height = 'auto'; this.style.height = Math.min(this.scrollHeight, 216) + 'px'; }
window.autosizeMsgInput = autosizeMsgInput;
document.getElementById('msg-input')?.addEventListener('input', autosizeMsgInput);

// ── Paste handling (images + files from clipboard) ──
// Route by which surface the user is in: IDE fullscreen → IDE chat, else main.
// Mirrors how dictate routes by detecting the active input.
function __activePasteCtxKey() {
  if (document.body && document.body.classList.contains('ide-fullscreen')) return 'ide';
  return 'main';
}
document.addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length > 0) {
    e.preventDefault();
    addFilesToUpload(files, __activePasteCtxKey());
  }
});

// ── Drag & drop (feature 93: works anywhere in main area) ──
// Configurable per surface: pass dropZoneId + ctxKey + overlayId to mount a
// second drop target on the IDE chat panel. Default behavior unchanged for
// the main chat (dropZone falls back to #main or #page-chat; auto-navigate
// to chat on drop).
function initDragDrop(opts) {
  const cfg = opts || {};
  const ctxKey = cfg.ctxKey || 'main';
  const overlayId = cfg.overlayId || 'drop-overlay';
  const dropZone = cfg.dropZoneId
    ? document.getElementById(cfg.dropZoneId)
    : (document.getElementById('main') || document.getElementById('page-chat'));
  if (!dropZone) return;
  let dragCounter = 0;

  // Create drop overlay
  let dropOverlay = document.getElementById(overlayId);
  if (!dropOverlay) {
    dropOverlay = document.createElement('div');
    dropOverlay.id = overlayId;
    dropOverlay.innerHTML = '<div class="drop-overlay-content"><span class="drop-icon">&#128206;</span><span>Drop files to attach</span></div>';
    dropZone.appendChild(dropOverlay);
  }

  dropZone.addEventListener('dragenter', (e) => {
    // Only show file drop overlay if dragging actual files (not internal drags like org chart)
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragCounter++;
    dropOverlay.classList.add('visible');
  });
  dropZone.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  dropZone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) { dragCounter = 0; dropOverlay.classList.remove('visible'); }
  });
  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dragCounter = 0;
    dropOverlay.classList.remove('visible');
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) {
      // Navigate to chat if not already there — only for the main surface;
      // an IDE drop should stay in the IDE.
      if (ctxKey === 'main' && typeof currentRoute === 'function' && currentRoute() !== 'chat') navigate('chat');
      addFilesToUpload(files, ctxKey);
    }
  });
}
initDragDrop();
// IDE drop zone: panel exists in the DOM at page load (hidden until user
// enters IDE view), so wiring it now is safe; events only fire once the
// panel is visible.
initDragDrop({ dropZoneId: 'ide-chat-panel', ctxKey: 'ide', overlayId: 'ide-drop-overlay' });

async function addFilesToUpload(files, ctxKey) {
  const key = ctxKey || 'main';
  const list = __uploadState(key);
  for (const f of files) {
    const isImage = f.type.startsWith('image/');
    // In the desktop app a picked or dropped file has a path on this computer:
    // the agent is handed that path and nothing is copied. A 2 GB recording
    // used to fail the upload cap silently and reach the model as a bare name.
    // Images still upload: the model is shown their pixels, not a path.
    let localPath = null;
    if (!isImage && window.desktop?.pathForFile) {
      try { localPath = window.desktop.pathForFile(f) || null; } catch { localPath = null; } // pasted data has no path: upload it
    }
    const entry = { name: f.name, size: f.size, type: f.type, isImage, url: null, dataUrl: null, localPath, _uploadPromise: null };

    // Local preview for images
    if (isImage) {
      const reader = new FileReader();
      reader.onload = () => { entry.dataUrl = reader.result; renderUploadPreviews(key); };
      reader.readAsDataURL(f);
    }

    list.push(entry);
    renderUploadPreviews(key);
    if (localPath) continue;

    // Upload to server in background — track the promise so sendMessage can await it
    const form = new FormData();
    form.append('file', f);
    entry._uploadPromise = (async () => {
      try {
        const res = await apiFetch('/api/upload', { method: 'POST', body: form, headers: {} });
        const data = await res.json();
        if (data.files && data.files[0]) entry.url = data.files[0].url;
      } catch (e) { console.warn('Upload failed:', e); }
    })();
  }
}

function removeUpload(index, ctxKey) {
  const key = ctxKey || 'main';
  __uploadState(key).splice(index, 1);
  renderUploadPreviews(key);
}

function previewImage(index, ctxKey) {
  const f = __uploadState(ctxKey)[index];
  if (f?.dataUrl) openLightbox(f.dataUrl);
}

// Status bar + context bar moved to /js/chat-status-bar.js
// Voice + clone modals moved to /js/chat-voice-modals.js


// ── The STREAMING chip ──
// The chip used to paint ONE boolean — "a turn exists" — so it read
// identically whether 34 tools were running or the server's event loop had
// been dead for two minutes. It now paints the live-turn signal
// (streamActivitySignal, thinking-phrases.js: flowing / working / silent),
// the same derivation the rotating thinking phrase gates itself on, so the
// two moving affordances can never tell the user different stories.

// The chip cannot wait for a store mutation to demote itself: the failure it
// exists to expose — the turn wedging or the server going away mid-turn —
// produces no further mutations, so a purely mutation-driven chip freezes on
// its last claim forever. This tick is the only clock in the path, and it
// does nothing at all unless the chat on screen is streaming.
const SIGNAL_TICK_MS = 3000;

// Paint the chip from the signal — and only when it actually changed, since
// this runs on every store mutation and a streaming turn mutates per token.
// dataset.signal is both the memo and the state hook.
function _paintStreamSignal(ind, sig) {
  const labelEl = ind.querySelector('.si-label');
  if (ind.dataset.signal === sig.state && (!labelEl || labelEl.textContent === sig.label)) return;
  ind.dataset.signal = sig.state;
  if (labelEl) labelEl.textContent = sig.label;
  const silent = sig.state === 'silent';
  const waiting = sig.state === 'waiting';
  // The pulsing dot is the chip's only moving part; when the stream has
  // stopped moving, so must it. Inline animation only — clearing the value
  // hands the dot straight back to .chat-dot.active-pulse in app.css.
  const dot = ind.querySelector('.chat-dot');
  if (dot) dot.style.animation = silent ? 'none' : '';
  ind.style.color = silent ? 'var(--muted)' : waiting ? 'var(--warn)' : 'var(--accent)';
  ind.style.borderColor = silent ? 'var(--border)' : waiting ? 'var(--warn)' : 'var(--accent-dim)';
  ind.style.cursor = waiting ? 'pointer' : '';
  // A click on the waiting chip goes to the card it speaks for.
  ind.dataset.approvalId = waiting && sig.approvalId ? sig.approvalId : '';
  ind.title = silent
    ? 'No output and no heartbeat from the running turn — it may be wedged. Send still injects into it.'
    : waiting
      ? 'The turn is waiting for you to approve or deny an action. Click to go to the card; it expires on its own.'
      : (sig.activity
        ? 'Running ' + sig.activity + ' — nothing on screen yet. The send button will inject into the running turn.'
        : 'A turn is in flight. The send button will inject into the running turn.');
}

// Single source of truth for "is a turn in flight for the chat I'm looking at"
// → drives the toolbar STREAMING indicator + the send-btn inject-mode style.
// Subscribed to ChatStreamStore so every store mutation re-evaluates the
// active-chat UI; concurrent streams (main chat + IDE chat) each get correct
// UI for their own active view because the predicate is per-session.
// The waiting chip is a link to its card (chat-render-approvals.js owns the
// scroll + flash). Bound once; the chip element is permanent.
(function bindWaitingChip() {
  if (typeof document === 'undefined') return;
  const ind = document.getElementById('stream-indicator');
  if (!ind || ind.dataset.waitBound) return;
  ind.dataset.waitBound = '1';
  ind.addEventListener('click', () => {
    const id = ind.dataset.approvalId;
    if (id && typeof announceApproval === 'function') announceApproval(id);
  });
})();

function updateStreamUI() {
  try {
    const active = (typeof window !== 'undefined' && window.activeChat) ? window.activeChat : null;
    const isStreamingHere = !!(active && typeof window.isStreaming === 'function' && window.isStreaming(active.id));
    const ind = document.getElementById('stream-indicator');
    if (ind) {
      ind.style.display = isStreamingHere ? 'inline-flex' : 'none';
      // A hidden chip has nothing to say; deriving the signal is only worth it
      // while a turn is actually in flight in this view.
      if (isStreamingHere) _paintStreamSignal(ind, window.streamActivitySignal(active.id));
    }
    const sendBtn = document.getElementById('send-btn');
    if (sendBtn) {
      sendBtn.classList.toggle('inject-mode', isStreamingHere);
      sendBtn.title = isStreamingHere
        ? 'Inject into the running turn (it is still working)'
        : 'Send message';
      sendBtn.innerHTML = isStreamingHere ? '&#8629;' : '&#9650;';
    }
    // Stop button visibility must derive from the SAME source of truth as the
    // indicator/send button. It used to be shown/hidden only imperatively
    // (shown on send, hidden in the finalize paths), so any missed finalize or
    // re-render left it desynced — intermittently stuck visible OR missing.
    // Binding it here re-asserts the correct state on every store mutation.
    const stopBtn = document.getElementById('stop-btn');
    if (stopBtn) stopBtn.style.display = isStreamingHere ? 'flex' : 'none';
    // The streaming caret (.msg-body.streaming::after) was the last turn-in-flight
    // affordance torn down only imperatively, in the one-shot finalize
    // (_finalizeWsTurn → finalizeLiveMessageInPlace). That finalize bails on a
    // redundant/replayed `done`, stranding the caret while this same reconciler
    // correctly flips the pill/stop idle — the caret then outlives the turn until
    // a refresh. Derive it from the same source of truth: once this view isn't
    // streaming, no bubble may keep the affordance. Idempotent, and safe because
    // the rAF rerender stops re-adding `.streaming` once isStreaming flips false.
    if (!isStreamingHere) {
      const msgs = document.getElementById('messages');
      if (msgs) msgs.querySelectorAll('.msg-body.streaming').forEach(b => b.classList.remove('streaming'));
    }
  } catch {}
}
window.updateStreamUI = updateStreamUI;
try { ChatStreamStore.subscribeAll(function() { updateStreamUI(); }); } catch {}
// See SIGNAL_TICK_MS: a wedged turn stops mutating the store, so the demotion
// to 'silent' needs a clock of its own. No-op unless a turn is live on screen.
setInterval(function() {
  try {
    if (window.activeChat && ChatStreamStore.isStreaming(window.activeChat.id)) updateStreamUI();
  } catch {}
}, SIGNAL_TICK_MS);
// (extracted to /js/chat-ws.js or /js/chat-helpers.js)






// Mirrored on window so the status-bar code path can read it from outside
// chat.js's lexical scope. Updated by the token-based updateContextBar
// (further up) when a `context_status` event arrives over the chat WS.
window.lastContextStatus = null;

// Agent Feeds (Mission Control) lives in /js/chat-agent-feeds.js.
// chat-agent-feeds.js calls window.sendChatWsControl(payload) for any
// agent-related WS message — defined here so that module never touches
// chat WS state directly. Returns true if the WS was open (caller may
// fall back to HTTP).
// (extracted to /js/chat-ws.js or /js/chat-helpers.js)



// Agent feed events are now handled inline in chatWs.onmessage (no monkey-patching)

// Init chat on page load
