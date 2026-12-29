// The chat box's history and drafts, kept per chat and per account.
//
// One message box serves every chat. Each (account, chat) pair is a scope: its
// own history, and its own draft (text, caret, selection and waiting files).
// Leaving a chat puts its draft away and shows the next chat's, so nothing
// typed, attached or recalled in one chat shows in another; a deleted or
// removed chat's draft and unconfirmed messages are dropped; a new account
// starts with nothing. The scope is read from the app's own open chat
// (env.activeChatId), never from a copy that may lag it.
//
// Sending goes capture → stillCurrent → consume → begin (chat-send.js): the
// message and its chat are captured before any wait, checked again after, and
// only then is the box emptied, and only of what was sent.
//
// Integration code (not part of the frozen baseline).

import { createHistoryStore } from './history-store.js';
import { createHistoryNavigator } from './history-navigator.js';
import { bindTextarea } from './textarea-binding.js';
import { createHistorySource } from './history-source.js';
import { createSubmissions } from './submissions.js';
import { trackOwnWords } from './own-words.js';

const NO_CHAT = '';
const MAX_SENT_PIECES = 50;

function draftKey(userId, chatId) {
  return JSON.stringify([userId, chatId || NO_CHAT]);
}

function historyScope(userId, chatId) {
  return chatId ? { userId, conversationId: chatId } : null;
}

export function createComposer(env) {
  const ta = env.textarea;
  const store = createHistoryStore();
  const source = createHistorySource(env);
  const drafts = new Map(); // draftKey -> { value, selectionStart, selectionEnd, selectionDirection, attachments, marks }
  const sentPieces = new Map(); // sentKey -> the pieces it was sent with, for one recalled with Up
  const sentKey = (chatId, text) => JSON.stringify([chatId, text]);
  const words = trackOwnWords(ta, { piecesOf: (text) => sentPieces.get(sentKey(current.chatId, text)) || (env.piecesOf ? env.piecesOf(current.chatId, text) : null) });
  let current = { userId: env.accountId(), chatId: env.activeChatId() };
  let epoch = 0; // bumps on every scope change, so a send can tell it was overtaken
  const known = new Set(); // chats this box has held state for, to drop it when they go

  const navigator = createHistoryNavigator({
    store,
    scope: historyScope(current.userId, current.chatId),
    prepareSnapshot: (scope) => store.replaceScope(scope, source.recordsFor(scope)),
  });

  const submissions = createSubmissions({
    record: (scope, text, details) => store.add(scope, text, details),
    recordInject: (scope, record) => source.addExtra(scope, record),
    restore: restoreFailed,
    isLive: (scope) => scope.userId === env.accountId() && env.chatExists(scope.conversationId),
  });

  function readBox() {
    return {
      value: ta.value,
      selectionStart: ta.selectionStart,
      selectionEnd: ta.selectionEnd,
      selectionDirection: ta.selectionDirection || 'none',
      attachments: (env.getPending() || []).slice(),
      marks: words.marks(),
    };
  }

  const isEmpty = (d) => !d || (d.value === '' && d.attachments.length === 0);

  // Writes the box without an input event, so nothing (the slash menu, a
  // mention list) reacts to it as typing.
  function writeBox(d) {
    ta.value = d ? d.value : '';
    if (d && d.pieces) words.putBackPieces(d.pieces);
    else words.putBack(d ? d.marks : []);
    const end = ta.value.length;
    ta.setSelectionRange(d ? Math.min(d.selectionStart, end) : end, d ? Math.min(d.selectionEnd, end) : end, d ? d.selectionDirection : 'none');
    env.setPending(d ? d.attachments.slice() : []);
    env.resize();
  }

  function putAwayDraft() {
    const browsed = navigator.takeDraft();
    const draft = browsed ? { ...browsed, marks: words.marksFor(browsed.value) } : readBox();
    const key = draftKey(current.userId, current.chatId);
    if (isEmpty(draft)) drafts.delete(key);
    else drafts.set(key, draft);
  }

  function enter(next, { keepDraft }) {
    if (keepDraft) putAwayDraft();
    else navigator.reset();
    current = next;
    epoch += 1;
    if (next.chatId) known.add(next.chatId);
    navigator.setScope(historyScope(next.userId, next.chatId));
    env.closeMenus();
    words.leave();
    writeBox(drafts.get(draftKey(next.userId, next.chatId)) || null);
  }

  // Everything this box holds for chat `id`: its draft, its history, the
  // injects it recalls and the messages still waiting for the server's word.
  function dropChatState(id) {
    const scope = historyScope(current.userId, id);
    drafts.delete(draftKey(current.userId, id));
    store.clearScope(scope);
    source.forgetScope(scope);
    submissions.dropScope(scope);
    known.delete(id);
  }

  // Chats that are gone (deleted here, removed by the server's list) take all
  // of it with them. The open chat is left to the app to close.
  function pruneMissing() {
    for (const id of [...known]) if (id !== current.chatId && !env.chatExists(id)) dropChatState(id);
  }

  /** Follow the app's open chat and account. True when the scope changed. */
  function syncScope() {
    const next = { userId: env.accountId(), chatId: env.activeChatId() };
    if (next.userId !== current.userId) {
      // A different account: nothing of the last one stays, typed or recalled.
      drafts.clear();
      sentPieces.clear();
      words.forget();
      known.clear();
      store.clearAll();
      source.forgetAll();
      submissions.dropAll();
      enter(next, { keepDraft: false });
      return true;
    }
    pruneMissing();
    if (next.chatId === current.chatId) return false;
    // The chat being left may itself be gone (deleted, removed elsewhere):
    // then nothing of it is put away, and once left, the rest of it goes.
    enter(next, { keepDraft: !current.chatId || env.chatExists(current.chatId) });
    pruneMissing();
    return true;
  }

  /** Chat `id` was deleted or removed: its draft, history and pending messages go. */
  function forgetChat(id) {
    if (!id) return;
    dropChatState(id);
    if (current.chatId === id) {
      navigator.reset();
      writeBox(null);
    }
    syncScope();
  }

  function restoreFailed(sub) {
    const d = {
      value: sub.text, selectionStart: sub.text.length, selectionEnd: sub.text.length, selectionDirection: 'none',
      attachments: sub.attachments.map((f) => ({ ...f, _uploadPromise: null })),
      ...(sub.pieces ? { pieces: sub.pieces } : {}),
    };
    const here = current.userId === sub.scope.userId && current.chatId === sub.scope.conversationId;
    const key = draftKey(sub.scope.userId, sub.scope.conversationId);
    if (here && !navigator.isBrowsing && isEmpty(readBox())) {
      writeBox(d);
      env.notify("Your message wasn't sent. It's back in the message box.");
    } else if (!here && !drafts.has(key)) {
      drafts.set(key, d);
      env.notify("A message you sent in another chat wasn't sent. It's back in that chat's message box.");
    } else {
      // Never over a newer draft: the message stays on screen in its chat to retry.
      env.notify("Your message wasn't sent. The box already had a newer draft, so it was left as it is.");
    }
  }

  const binding = bindTextarea(ta, navigator, {
    notifyInput: false,
    isMenuOpen: () => env.isMenuOpen(),
    getAttachments: () => env.getPending() || [],
    applyAttachments: (list) => env.setPending(list),
    onApplied: () => env.resize(),
    isOnEdgeRow: env.isOnEdgeRow || undefined,
  });

  return Object.freeze({
    syncScope,
    forgetChat,
    accepted: submissions.accepted,
    settle: submissions.settle,

    /** What is about to be sent, and from where: taken before any wait. Null
     *  when the box had not caught up with the open chat: it shows that chat's
     *  draft now, and nothing is sent. */
    capture(opts = {}) {
      if (syncScope()) return null;
      const box = readBox();
      return Object.freeze({ userId: current.userId, chatId: current.chatId, epoch, value: box.value, pieces: words.pieces(), attachments: box.attachments, fromApp: !!opts.fromApp });
    },

    /** Still the same account, chat and scope as when the send was captured. */
    stillCurrent(origin) {
      return !!origin && origin.epoch === epoch && origin.userId === env.accountId() && origin.chatId === env.activeChatId()
        && (!origin.chatId || env.chatExists(origin.chatId));
    },

    /** Empties the box of what is being sent: text typed since and files added since stay. */
    consume(origin, opts = {}) {
      const draft = navigator.takeDraft();
      const sentFiles = new Set(origin.attachments);
      if (ta.value === origin.value) ta.value = '';
      if (opts.files !== false) env.setPending((env.getPending() || []).filter((f) => !sentFiles.has(f)));
      // A recalled message was sent: the draft it stood in for comes back.
      if (draft && !isEmpty(draft) && isEmpty(readBox())) writeBox(draft);
      else env.resize();
    },

    /** The message was handed to the transport under `sub.id`. */
    begin(origin, sub) {
      if (sub.chatId) known.add(sub.chatId);
      const { pieces } = sub;
      sentPieces.delete(sentKey(sub.chatId, sub.text));
      if (pieces) {
        sentPieces.set(sentKey(sub.chatId, sub.text), pieces);
        if (sentPieces.size > MAX_SENT_PIECES) sentPieces.delete(sentPieces.keys().next().value);
      }
      return submissions.begin({ ...sub, scope: { userId: origin.userId, conversationId: sub.chatId }, fromApp: origin.fromApp });
    },

    /** Whose words the box holds (own-words.js). */
    words,

    get navigator() { return navigator; },
    get store() { return store; },
    get submissions() { return submissions; },

    dispose() {
      binding.dispose();
      submissions.dropAll();
    },
  });
}
