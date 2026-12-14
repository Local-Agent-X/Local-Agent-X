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

/* global activeChat, chats, renderUploadPreviews, _echoComparable, userRowAttachments, showControlErrorToast */

const openChat = () => (typeof activeChat !== 'undefined' ? activeChat : null);
const allChats = () => (typeof chats !== 'undefined' && Array.isArray(chats) ? chats : []);
const findChat = (id) => allChats().find((c) => c && c.id === id) || null;
const mainUploads = () => (window.__uploadContexts && window.__uploadContexts.main) || null;

let accountEpoch = 0;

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

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
else mount();
