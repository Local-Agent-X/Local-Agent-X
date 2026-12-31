// ── Chat: Helpers (compaction / md toggle / worker bubbles / messageEl) ──
//
// Grab-bag of chat-page helpers that share no obvious larger module:
//   - compactChat + the markdown-preview toggle (feature 90)
//   - formatMsgTime (used by render path)
//   - ensureWorkerBubble + appendStaticWorkerBubble + _workerBubbles state
//     (legacy hold-over from JARVIS-mode worker_stream rendering — left
//     intact for now; renderMessages still uses appendStaticWorkerBubble
//     for persisted _worker rows from before that path was suppressed.)
//   - addMessageEl (the workhorse DOM builder for every message bubble)
//
// Extracted from chat.js.
//
// External deps from chat.js / shared.js:
//   - apiFetch, esc, md          (shared.js)
//   - activeChat, saveChats      (app.js)
//   - autoScroll, renderMessages, updateContextBar (chat.js — auto-window)

// ── Context compaction (like Claude Code) ──
// Keeps full chat visible in UI, but tells the server to summarize old messages
// for the AI. The chat record on disk stays complete.
async function compactChat() {
  if (!activeChat || window.__laxCompacting) return;
  if (typeof ChatStreamStore !== 'undefined' && ChatStreamStore.isStreaming(activeChat.id)) return;
  // sendMessage waits on this, so a message typed meanwhile sends after.
  const run = compactActiveChat();
  window.__laxCompacting = run;
  try { await run; } finally { if (window.__laxCompacting === run) window.__laxCompacting = null; }
}

/** Start a new chat that begins with a summary of this one (the long chat
 *  stays as it is). The server writes the summary into the new chat before
 *  it is shown, so its first message already carries it. */
async function continueInNewChat() {
  if (!activeChat || window.__laxCompacting) return;
  if (typeof ChatStreamStore !== 'undefined' && ChatStreamStore.isStreaming(activeChat.id)) return;
  const from = activeChat;
  const newId = 'chat-' + uid();
  const bar = document.getElementById('context-bar');
  if (bar) bar.innerHTML = '<span class="ctx-dot yellow"></span><span class="ctx-text">Summarizing this chat for a new one...</span>';
  let data = null;
  try {
    const res = await apiFetch('/api/compact/continue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: from.id, newSessionId: newId }),
    });
    data = await res.json();
  } catch (e) { data = { ok: false, reason: String(e && e.message || e) }; }
  if (!data || !data.ok) {
    if (bar) bar.innerHTML = `<span class="ctx-dot yellow"></span><span class="ctx-text">${esc((data && (data.reason || data.error)) || 'Could not start a new chat')}</span>`;
    return;
  }
  // Plan mode goes along (src/session/chat-goes-on.ts), and this chat is not
  // subscribed yet, so no session_snapshot has said so: show it on the Plan chip.
  if (data.planMode === true) {
    window._laxPlanMode = window._laxPlanMode || {};
    window._laxPlanMode[newId] = true;
  }
  newChat(from.projectId, from.mode, newId);
  activeChat.title = (from.title || 'Chat') + ' (continued)';
  activeChat.continuedFrom = from.id;
  try { window.activeChat = activeChat; } catch {}
  saveChats(); renderSidebar();
  const el = document.getElementById('messages');
  if (el) {
    const marker = document.createElement('div');
    marker.style.cssText = 'text-align:center;padding:12px;font-family:var(--mono);font-size:.7rem;color:var(--accent);border-top:1px dashed var(--border);border-bottom:1px dashed var(--border);margin:12px 0';
    marker.textContent = `— continued from "${from.title || 'an earlier chat'}": its ${data.carried} messages are summarized for the agent —`;
    el.appendChild(marker);
  }
}

// Chats this tab asked to compact, by id: null while it waits for the answer,
// then when it came. The server tells every tab, this one too.
var _compactAsked = new Map();
var COMPACT_ECHO_MS = 10000;

// Mark a chat as compacted: its gauge reading is from before, and, when it is
// the chat on screen, a line says where.
function markChatCompacted(chat, data) {
  chat.compactedAt = data.compactedAt || chat.messages.length - 20;
  saveChats();
  if (!activeChat || activeChat.id !== chat.id) return;
  // The pre-compact reading is now too high; the next request measures it.
  if (window.lastContextStatus) window.lastContextStatus = Object.assign({}, window.lastContextStatus, { stale: true, compacted: true });
  const el = document.getElementById('messages');
  const marker = document.createElement('div');
  marker.style.cssText = 'text-align:center;padding:12px;font-family:var(--mono);font-size:.7rem;color:var(--accent);border-top:1px dashed var(--border);border-bottom:1px dashed var(--border);margin:12px 0';
  marker.textContent = `— context compacted: every message stays in this chat; the agent now gets a summary of the older ${data.oldCount} and the last ${data.recentCount} in full —`;
  el.appendChild(marker);
  autoScroll();
}

// The `chat_compacted` frame: another tab or the phone compacted a chat. This
// tab's own compact marks it from the answer, so its echo is skipped.
function onChatCompacted(msg) {
  if (_compactAsked.has(msg.sessionId)) {
    const answered = _compactAsked.get(msg.sessionId);
    if (answered === null || Date.now() - answered < COMPACT_ECHO_MS) return;
  }
  const chat = Array.isArray(chats) ? chats.find((c) => c.id === msg.sessionId) : null;
  if (!chat) return;
  markChatCompacted(chat, msg);
  if (activeChat && activeChat.id === chat.id) updateContextBar();
}

async function compactActiveChat() {
  const chat = activeChat;
  console.log('[compact] Starting compact for', activeChat.id, 'with', activeChat.messages.length, 'frontend messages');

  const bar = document.getElementById('context-bar');
  if (bar) bar.innerHTML = '<span class="ctx-dot yellow"></span><span class="ctx-text">Compacting context...</span>';

  _compactAsked.set(chat.id, null);
  try {
    const res = await apiFetch('/api/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: chat.id }),
    });
    const data = await res.json();
    console.log('[compact] Response:', data);
    if (data.ok) {
      _compactAsked.set(chat.id, Date.now());
      markChatCompacted(chat, data);
    } else {
      _compactAsked.delete(chat.id);
      console.warn('[compact] Not compacted:', data.reason);
      if (bar) bar.innerHTML = `<span class="ctx-dot yellow"></span><span class="ctx-text">${esc(data.reason || 'Compact failed')}</span>`;
    }
  } catch (e) {
    _compactAsked.delete(chat.id);
    console.warn('Compact failed:', e);
    if (bar) bar.innerHTML = `<span class="ctx-dot red"></span><span class="ctx-text">Compact error: ${esc(e.message)}</span>`;
  }
  updateContextBar();
}

// Markdown preview toggle state (feature 90)
let mdPreviewMode = true; // true = rendered, false = raw

function toggleMdPreview() {
  mdPreviewMode = !mdPreviewMode;
  const btn = document.getElementById('md-toggle-btn');
  if (btn) { btn.textContent = mdPreviewMode ? 'Raw' : 'Preview'; btn.title = mdPreviewMode ? 'Show raw markdown' : 'Show rendered markdown'; }
  renderMessages();
}

function formatMsgTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const diff = now - d;
  const mins = Math.floor(diff / 60000);
  const hrs = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (days === 0) return time;
  if (days === 1) return 'Yesterday ' + time;
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + time;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

// Worker bubbles — Step 1 of JARVIS-mode. Per-opId map of the streaming
// chat bubbles owned by background workers. Created lazily on first
// worker_stream event for an opId, finalized on worker_done. Lives
// outside chat.activeChat.messages because workers can stream
// independent of the main agent's turn boundary.
const _workerBubbles = new Map(); // opId -> { div, content, contentEl }

function ensureWorkerBubble(opId, taskHint) {
  if (_workerBubbles.has(opId)) return _workerBubbles.get(opId);
  const el = document.getElementById('messages');
  if (!el) return null;
  // Use the assistant-bubble layout so the worker message flows inline
  // with chat. Previously inline styles + raw <pre> placement caused the
  // bubble to render way below other messages with weird spacing.
  const div = document.createElement('div');
  div.className = 'msg assistant worker-bubble streaming';
  div.setAttribute('role', 'article');
  div.setAttribute('aria-label', 'Worker message');
  div.dataset.opId = opId;
  const labelText = taskHint ? `⚙ Worker — ${esc(taskHint)}` : '⚙ Worker';
  div.innerHTML =
    `<div class="msg-label">${labelText}</div>` +
    `<div class="msg-body"><div class="worker-content"></div></div>` +
    `<div class="msg-footer"></div>`;
  // One-time CSS for worker tinting — keeps the visual distinct from
  // main agent without a stylesheet migration.
  const styleId = '_workerBubbleCSS';
  if (!document.getElementById(styleId)) {
    const s = document.createElement('style');
    s.id = styleId;
    s.textContent =
      '.msg.assistant.worker-bubble .msg-label{color:#9d9bff}' +
      '.msg.assistant.worker-bubble .msg-body{border-left:2px solid #4a4870;padding-left:10px;opacity:.92}' +
      '.msg.assistant.worker-bubble .worker-content{white-space:pre-wrap;font-size:.92rem;line-height:1.45}';
    document.head.appendChild(s);
  }
  el.appendChild(div);
  // Migrate pin-bottom to this worker bubble so the prior assistant
  // ("Kicking off ..." reply) doesn't keep its ~100vh viewport reservation
  // below it, which would push the worker stream way down the page and
  // visually separate the kickoff message from the worker output.
  document.querySelectorAll('.msg.assistant.pin-bottom').forEach(prev => prev.classList.remove('pin-bottom'));
  div.classList.add('pin-bottom');
  if (typeof Spring !== 'undefined') {
    try { Spring.fadeIn(div, { preset: 'stiff', slide: true, slideFrom: 8 }); } catch {}
  }
  try { el.scrollTop = el.scrollHeight; } catch {}
  const contentEl = div.querySelector('.worker-content');
  const entry = { div, content: '', contentEl, taskHint: taskHint || null };
  _workerBubbles.set(opId, entry);
  return entry;
}

// Static worker-bubble for renderMessages — recreates a finished worker
// bubble from a persisted activeChat.messages entry (msg._worker === true).
// Mirrors ensureWorkerBubble's DOM shape but without the streaming class
// or the in-flight registry. Used after a worker_done has copied content
// into messages so subsequent renderMessages() calls keep the bubble.
function appendStaticWorkerBubble(opId, content, taskHint, status) {
  const el = document.getElementById('messages');
  if (!el) return null;
  const div = document.createElement('div');
  div.className = 'msg assistant worker-bubble done status-' + (status || 'completed');
  div.setAttribute('role', 'article');
  div.setAttribute('aria-label', 'Worker message');
  if (opId) div.dataset.opId = opId;
  const labelText = taskHint ? `⚙ Worker — ${esc(taskHint)}` : '⚙ Worker';
  div.innerHTML =
    `<div class="msg-label">${labelText}</div>` +
    `<div class="msg-body"><div class="worker-content"></div></div>` +
    `<div class="msg-footer"></div>`;
  const contentEl = div.querySelector('.worker-content');
  if (contentEl) contentEl.textContent = content || '';
  el.appendChild(div);
  return div;
}

// The files a user message carries, as its row shows them: images as
// thumbnails that open in the viewer (image-viewer.js, by its one click
// listener), other files as named badges. '' for none.
function messageAttachmentsHtml(attachments) {
  if (!attachments || !attachments.length) return '';
  return '<div class="msg-attachments">' + attachments.map(a => {
    if (a.isImage && a.dataUrl) {
      return `<img src="${esc(a.dataUrl)}" alt="${esc(a.name)}" title="${esc(a.name)}" loading="lazy" />`;
    } else if (a.isImage && a.url) {
      const authedUrl = a.url.startsWith('/uploads/') ? a.url + (a.url.includes('?') ? '&' : '?') + 'token=' + AUTH_TOKEN : a.url;
      return `<img src="${esc(authedUrl)}" alt="${esc(a.name)}" title="${esc(a.name)}" loading="lazy" />`;
    } else if (a.isImage) {
      return `<div class="att-badge"><span>&#128444;</span> ${esc(a.name)}</div>`;
    } else {
      return `<div class="att-badge"><span>&#128196;</span> ${esc(a.name)} (${(a.size / 1024).toFixed(1)}KB)</div>`;
    }
    }).join('') + '</div>';
}

// A message the user sent while the turn ran, drawn inside the reply where the
// agent read it (chat-render-artifacts.js): its words and the files sent with it.
function buildInjectBubble(b) {
  const div = document.createElement('div');
  div.className = 'inline-inject' + (b.queueState === 'queued' ? ' queued' : '');
  if (b.injectId) div.dataset.injectId = b.injectId;
  const bubble = document.createElement('div');
  bubble.className = 'inline-inject-bubble';
  bubble.innerHTML = messageAttachmentsHtml(b.attachments);
  bubble.appendChild(document.createTextNode(b.text || ''));
  div.appendChild(bubble);
  if (b.queueState === 'queued' && window.laxSendNow && activeChat) window.laxSendNow.attach(div, activeChat.id, b.injectId);
  return div;
}

function addMessageEl(role, text, attachments) {
  const el = document.getElementById('messages');
  const div = document.createElement('div'); div.className = 'msg ' + role;
  div.setAttribute('role', 'article');
  div.setAttribute('aria-label', role === 'user' ? 'Your message' : 'Assistant message');
  const attachHtml = messageAttachmentsHtml(attachments);
  const bodyContent = role === 'assistant' ? (mdPreviewMode ? md(text) : `<pre class="raw-md">${esc(text)}</pre>`) : esc(text);
  // Timestamp
  const ts = arguments[3]; // optional 4th arg: timestamp
  const timeStr = ts ? formatMsgTime(ts) : '';
  const timeHtml = timeStr ? `<span class="msg-time">${timeStr}</span>` : '';
  div.innerHTML = `<div class="msg-label">${role === 'user' ? 'You' : 'Assistant'}</div><div class="msg-body">${attachHtml}${bodyContent}</div><div class="msg-footer">${timeHtml}</div>`;
  el.appendChild(div);
  const imgs = div.querySelectorAll('.msg-attachments img');
  // Scroll after images load (they change height)
  imgs.forEach(img => img.onload = () => autoScroll());
  // One of many rows: whoever draws them pins and scrolls once they are all in
  // (chat-render-window.js).
  if (typeof rowsAreInBulk === 'function' && rowsAreInBulk()) return div;
  // Migrate the viewport-height pin to the newest assistant bubble. Without
  // this, an agent-emitted follow-up message (build progress, multi-stage
  // reply, op-status update — anything that doesn't go through the user-send
  // flow) lands below the prior bubble's reserved 100vh-of-room and shows
  // up as a giant gap between the two messages.
  if (role === 'assistant') {
    document.querySelectorAll('.msg.assistant.pin-bottom').forEach(prev => prev.classList.remove('pin-bottom'));
    div.classList.add('pin-bottom');
  }
  // Spring entrance for new messages
  if (typeof Spring !== 'undefined') {
    Spring.fadeIn(div, { preset: 'stiff', slide: true, slideFrom: 8 });
  }
  autoScroll();
  return div;
}

// ──────────────────

