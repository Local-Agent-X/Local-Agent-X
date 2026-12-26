// ── Chat: a spoken turn's reply bubble, and what the turn is doing ──
//
// A spoken turn runs on the voice socket, not the chat one, so ChatStreamStore
// never hears of it: the first spoken words replaced the thinking dots, and a
// turn that then worked for two minutes looked finished, with the Overview
// saying nothing was running (2026-12-25). The turn is kept here as an entry of
// the same shape, filled by the same reducer, and its bubble ends with the same
// status line a typed reply has (chat-turn-flow.js renderTurnNow).
//
// chat-voice-ws-handler.js calls in: noteVoiceCall when the call opens,
// beginVoiceTurn, noteVoiceTurnEvent for each piece of text and each tool step,
// endVoiceTurn however the turn ends. side-overview.js reads voiceTurnOf.
//
// External deps (at call time): _chatStreamReduce, _ChatBlocks, renderTurnNow,
// isProgressTool, isContentIdle, _endsInText.

let _voiceCallChatId = '';
let _voiceTurn = null; // { sessionId, entry, bodyEl, shown }
let _voiceTurnTimer = null;

// The chat the open call belongs to, which need not be the one on screen.
function noteVoiceCall(sessionId) {
  _voiceCallChatId = sessionId || '';
}

function beginVoiceTurn(bodyEl) {
  endVoiceTurn();
  const now = Date.now();
  const entry = { content: '', reasoning: '', blocks: [], toolEvents: [], progressByTool: {}, turnStartedMs: now, lastContentMs: now };
  window._ChatBlocks.resetBlocks(entry);
  _voiceTurn = { sessionId: _voiceCallChatId, entry, bodyEl: bodyEl || null, shown: '' };
  _paintVoiceTurn();
  // The line also changes when nothing arrives: writing goes quiet.
  _voiceTurnTimer = setInterval(_paintVoiceLine, 1000);
}

// A { type: 'stream', delta } or a tool_start / tool_end step.
function noteVoiceTurnEvent(event) {
  if (!_voiceTurn) return;
  window._chatStreamReduce(_voiceTurn.entry, event, Date.now(), {});
  _paintVoiceTurn();
}

function endVoiceTurn() {
  if (_voiceTurnTimer) { clearInterval(_voiceTurnTimer); _voiceTurnTimer = null; }
  const turn = _voiceTurn;
  _voiceTurn = null;
  if (!turn || !turn.bodyEl) return;
  const line = turn.bodyEl.querySelector('.turn-now');
  if (line) line.remove();
  // Cut off or failed before a word: there is no reply to leave on screen.
  const row = turn.bodyEl.closest('.msg');
  if (row && !turn.entry.content.trim()) row.remove();
}

// The spoken turn running in this chat, as a ChatStreamStore-shaped entry, or null.
function voiceTurnOf(chatId) {
  return _voiceTurn && chatId && _voiceTurn.sessionId === chatId ? _voiceTurn.entry : null;
}

function _paintVoiceTurn() {
  const { entry, bodyEl } = _voiceTurn;
  if (!bodyEl) return;
  let text = bodyEl.querySelector('.voice-reply-text');
  if (!text) {
    bodyEl.textContent = '';
    text = document.createElement('div');
    text.className = 'voice-reply-text';
    bodyEl.appendChild(text);
  }
  // Plain text, not markdown: re-rendering the block on every delta jittered.
  if (text.textContent !== entry.content) text.textContent = entry.content;
  _paintVoiceLine();
}

// Rebuilt only when what it says changes; its clocks tick on their own.
function _paintVoiceLine() {
  if (!_voiceTurn || !_voiceTurn.bodyEl) return;
  const { entry, bodyEl } = _voiceTurn;
  const calls = entry.toolEvents.filter((t) => !isProgressTool(t.name));
  const writing = !isContentIdle(entry) && _endsInText(entry.blocks) && !entry.toolsSinceText;
  const shown = calls.length + (writing ? ':writing' : '');
  const old = bodyEl.querySelector('.turn-now');
  if (old && _voiceTurn.shown === shown) return;
  const line = renderTurnNow(calls, { live: true, startedMs: entry.turnStartedMs, writing });
  // This bubble has no group of calls for a click to open.
  line.classList.remove('opens-group');
  for (const attr of ['role', 'tabindex', 'title']) line.removeAttribute(attr);
  if (old) old.replaceWith(line); else bodyEl.appendChild(line);
  _voiceTurn.shown = shown;
}
