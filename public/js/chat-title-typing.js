// ── Sidebar: a chat's name, typed in ──
// The model names a new chat while its first reply is written
// (src/session/chat-title.ts). Until the name arrives the chat's row keeps the
// label of a chat with no name yet, never the first words of the message; then
// the name is typed into the row. The server says both on the chat socket
// (`chat_title`: title null while a name is being written, then the name), so
// every window shows the same thing. The sidebar's rows draw their title
// through chatTitleHtml.

// A name that never arrives (the socket dropped, an older server) stops being
// waited for: the naming call itself gives up after 8 s (classify-with-llm.ts).
const TITLE_PENDING_MAX_MS = 12000;
const TITLE_TYPE_TICK_MS = 28;
// The longest name (60 characters) is typed in about a second.
const TITLE_TYPE_TICKS = 40;

const _titlePendingSince = {}; // chat id → when its name started being waited for
let _titleTyping = null;       // { id, chars, shown, timer } for the one name being typed

function isChatTitlePending(id) {
  const since = _titlePendingSince[id];
  return !!since && Date.now() - since < TITLE_PENDING_MAX_MS;
}

/** A name is being written for this chat: its row holds its title back. */
function markChatTitlePending(id) {
  if (!id) return;
  _titlePendingSince[id] = Date.now();
  setTimeout(() => {
    if (!_titlePendingSince[id] || isChatTitlePending(id)) return;
    delete _titlePendingSince[id];
    if (typeof renderSidebar === 'function') renderSidebar();
  }, TITLE_PENDING_MAX_MS + 50);
}

/** What a chat with no name yet is called (newChat in app-sidebar-actions.js). */
function unnamedChatLabel(c) {
  return typeof chatModeOf === 'function' && chatModeOf(c) === 'code' ? 'New code session' : 'New Chat';
}

/** The chat's title once any typing is done: its name, or the no-name label while one is written. */
function chatTitleSettled(c) {
  return isChatTitlePending(c.id) ? unnamedChatLabel(c) : (c.title || '');
}

/** The row's title text as markup: held back, mid-typing, or the title itself. */
function chatTitleHtml(c) {
  if (isChatTitlePending(c.id)) return `<span data-title-of="${esc(c.id)}" class="title-pending">${esc(unnamedChatLabel(c))}</span>`;
  if (_titleTyping && _titleTyping.id === c.id) {
    return `<span data-title-of="${esc(c.id)}" class="title-typing">${esc(_titleTyping.chars.slice(0, _titleTyping.shown).join(''))}</span>`;
  }
  return `<span data-title-of="${esc(c.id)}">${esc(c.title || '')}</span>`;
}

function _stopTitleTyping() {
  if (!_titleTyping) return;
  clearInterval(_titleTyping.timer);
  _titleTyping = null;
}

/** Type the chat's (already stored) title into its rows, a few characters a tick. */
function typeChatTitle(id, title) {
  _stopTitleTyping();
  const still = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const chars = Array.from(title);
  if (still || chars.length === 0) { renderSidebar(); return; }
  const step = Math.max(1, Math.ceil(chars.length / TITLE_TYPE_TICKS));
  const typing = { id, chars, shown: 0, timer: 0 };
  typing.timer = setInterval(() => {
    typing.shown = Math.min(chars.length, typing.shown + step);
    if (typing.shown >= chars.length) { _stopTitleTyping(); renderSidebar(); return; }
    // Painted in place: the sidebar redraws for other reasons mid-typing, and
    // a row drawn then starts from the same count (chatTitleHtml).
    const text = chars.slice(0, typing.shown).join('');
    document.querySelectorAll('[data-title-of]').forEach((el) => { if (el.dataset.titleOf === id) el.textContent = text; });
  }, TITLE_TYPE_TICK_MS);
  _titleTyping = typing;
  renderSidebar();
}

/** The server's word on a chat's name (`chat_title`). */
function handleChatTitle(msg) {
  const id = msg.sessionId;
  if (msg.title === null) { markChatTitlePending(id); renderSidebar(); return; }
  const chat = chats.find(c => c.id === id);
  // A chat this window does not list yet gets its title with the list (app-sync.js).
  const shown = chat ? chatTitleSettled(chat) : '';
  delete _titlePendingSince[id];
  if (!chat || typeof msg.title !== 'string' || !msg.title) { renderSidebar(); return; }
  if (chat.title !== msg.title) { chat.title = msg.title; saveChats(); }
  if (shown === msg.title) renderSidebar();
  else typeChatTitle(id, msg.title);
}
