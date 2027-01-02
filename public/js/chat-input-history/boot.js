// Mounts the chat box's history on #msg-input, once, and hands the page's
// classic scripts `window.laxComposer`: chat lifecycle (app-sidebar-actions.js,
// app-sync.js, chat-ws-handler-misc.js), sending (chat-send*.js) and the
// server's acknowledgments (chat-ws-handler.js) reach the composer through it.
//
// What the composer reads from the page, and where it comes from:
//   - the open chat: `activeChat` (app-state.js), the binding the app sends
//     into. window.activeChat is only a mirror, which the background sync does
//     not refresh when it swaps the chat object.
//   - the chats: `chats` (app-state.js)
//   - the waiting files: the main upload context (chat-uploads.js). The IDE's
//     own upload context is never touched.
//   - the account: the page's operator token. A new token (signed in again in
//     another tab, rotated in Settings) is a new account here.
//
// Integration code (not part of the frozen baseline).

import { createComposer } from './composer.js';
import { createCaretRowProbe } from './caret-rows.js';
import { trackOwnWords } from './own-words.js';

/* global activeChat, chats, renderUploadPreviews, _echoComparable, userRowAttachments, showControlErrorToast */

const openChat = () => (typeof activeChat !== 'undefined' ? activeChat : null);
const allChats = () => (typeof chats !== 'undefined' && Array.isArray(chats) ? chats : []);
const findChat = (id) => allChats().find((c) => c && c.id === id) || null;
const mainUploads = () => (window.__uploadContexts && window.__uploadContexts.main) || null;

let accountEpoch = 0;

// Whose words each message box holds: the chat's, the App IDE's, the Apps page's
// and a project page's (own-words.js). The page's scripts ask by the box's id.
const followed = new Map();

function followBoxes() {
  for (const id of ['ide-chat-input', 'apps-chat-input', 'project-chat-input']) {
    const box = document.getElementById(id);
    if (box && !followed.has(id)) followed.set(id, trackOwnWords(box));
  }
  window.laxOwnWords = Object.freeze({
    /** The pieces of a box's text, typed and pasted; null when all of it was typed. */
    pieces: (id) => { const words = followed.get(id); return words ? words.pieces() : null; },
    /** The box was just given a sent message that named its pieces. */
    putBackPieces: (id, pieces) => { const words = followed.get(id); if (words && pieces) words.putBackPieces(pieces); },
    /** Puts text of the page's own before what a box holds. False when the box isn't followed. */
    writePageText: (id, written) => { const words = followed.get(id); if (words) words.writePageText(written); return !!words; },
  });
}

function mount() {
  const textarea = document.getElementById('msg-input');
  if (!textarea || window.laxComposer) return;
  const probe = createCaretRowProbe(textarea);
  const composer = createComposer({
    textarea,
    activeChatId: () => { const c = openChat(); return c && c.id ? c.id : null; },
    chatExists: (id) => !!findChat(id),
    chatMessages: (id) => { const c = findChat(id); return c && Array.isArray(c.messages) ? c.messages : null; },
    accountId: () => 'operator#' + accountEpoch,
    getPending: () => { const u = mainUploads(); return (u && u.getState()) || []; },
    setPending: (list) => {
      const u = mainUploads();
      if (!u) return;
      u.setState(list);
      if (typeof renderUploadPreviews === 'function') renderUploadPreviews('main');
    },
    typed: (content) => (typeof _echoComparable === 'function' ? _echoComparable(content) : String(content).trim()),
    piecesOf: (id, text) => {
      const c = findChat(id);
      const rows = c && Array.isArray(c.messages) ? c.messages : [];
      const row = rows.findLast((r) => r && r.role === 'user' && typeof _echoComparable === 'function' && _echoComparable(r.content) === text);
      return row && Array.isArray(row._typedParts) ? row._typedParts : null;
    },
    rowAttachments: (row) => (typeof userRowAttachments === 'function' ? userRowAttachments(row) : row.attachments),
    isMenuOpen: () => !!(window.laxSlashPopup && window.laxSlashPopup.isOpen()),
    closeMenus: () => { if (window.laxSlashPopup) window.laxSlashPopup.close(); },
    resize: () => { if (typeof window.autosizeMsgInput === 'function') window.autosizeMsgInput.call(textarea); },
    notify: (text) => {
      if (typeof showControlErrorToast === 'function') showControlErrorToast(text);
      else console.warn('[composer]', text);
    },
    isOnEdgeRow: (direction) => probe.isOnEdgeRow(direction),
  });

  function accountChanged() {
    accountEpoch += 1;
    composer.syncScope();
  }

  // Another tab signed in with a different token.
  window.addEventListener('storage', (e) => {
    if (e.key === 'lax_token' && e.oldValue !== e.newValue) accountChanged();
  });

  followed.set(textarea.id, composer.words);

  window.laxComposer = Object.freeze({
    syncScope: composer.syncScope,
    forgetChat: composer.forgetChat,
    accountChanged,
    capture: composer.capture,
    stillCurrent: composer.stillCurrent,
    consume: composer.consume,
    begin: composer.begin,
    accepted: composer.accepted,
    settle: composer.settle,
  });
}

function boot() {
  mount();
  followBoxes();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
