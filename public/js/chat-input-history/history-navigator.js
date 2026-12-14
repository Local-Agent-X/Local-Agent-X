// DOM-free state machine for browsing a scope's history with Up/Down.
//
// Integration change (after the frozen baseline): files. `state.attachments`
// (optional) is the list of files waiting with the draft; it is saved with the
// draft and given back with it, every recalled entry comes with its own files
// (`result.attachments`, fresh objects), and a change to the list the machine
// last handed out ends browsing like a change to the text does. Also:
// `prepareSnapshot(scope)` (option) runs just before a browse takes its
// snapshot, `takeDraft()` ends browsing and hands back the saved draft, and
// `recordSuccess` passes its third argument (`attachments`, `id`, `at`) to
// the store.

import { isValidScope, scopeKey } from './history-store.js';

function copyScope(scope) {
  return isValidScope(scope)
    ? Object.freeze({ userId: scope.userId, conversationId: scope.conversationId })
    : null;
}

function sameList(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function readSnapshot(store, scope) {
  if (typeof store.records === 'function') return store.records(scope);
  return store.entries(scope).map((text) => ({ text, attachments: [] }));
}

export function createHistoryNavigator({ store, scope = null, prepareSnapshot = null } = {}) {
  if (!store || typeof store.entries !== 'function' || typeof store.add !== 'function') {
    throw new TypeError('createHistoryNavigator requires a history store');
  }

  let current = copyScope(scope);
  // While browsing: { snapshot, index, draft, edits, expected, expectedFiles }.
  // snapshot is a private copy (oldest -> newest), index points into it,
  // draft is the exact pre-browsing input state, edits holds per-entry
  // unsent edits, expected is the value this machine last showed and
  // expectedFiles the file list it last handed out.
  let session = null;

  function reset() {
    session = null;
  }

  function changedOutside(state) {
    if (state.value !== session.expected) return true;
    return Array.isArray(state.attachments) && !sameList(state.attachments, session.expectedFiles);
  }

  function showEntry() {
    const { snapshot, index, edits } = session;
    const value = edits.has(index) ? edits.get(index) : snapshot[index].text;
    const attachments = snapshot[index].attachments.map((f) => ({ ...f }));
    session.expected = value;
    session.expectedFiles = attachments.slice();
    return {
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
      selectionDirection: 'none',
      attachments,
      isDraft: false,
      entryIndex: index,
      total: snapshot.length,
      edited: edits.has(index),
    };
  }

  return Object.freeze({
    get scope() {
      return current;
    },

    get isBrowsing() {
      return session !== null;
    },

    setScope(nextScope) {
      reset();
      current = copyScope(nextScope);
    },

    reset,

    takeDraft() {
      if (session === null) return null;
      const { draft } = session;
      reset();
      return { ...draft, attachments: draft.attachments.slice() };
    },

    up(state) {
      if (current === null) return null;
      if (session !== null && changedOutside(state)) reset();
      if (session === null) {
        if (typeof prepareSnapshot === 'function') prepareSnapshot(current);
        const snapshot = readSnapshot(store, current);
        if (snapshot.length === 0) return null;
        const files = Array.isArray(state.attachments) ? state.attachments.slice() : [];
        session = {
          snapshot,
          index: snapshot.length,
          draft: {
            value: state.value,
            selectionStart: state.selectionStart,
            selectionEnd: state.selectionEnd,
            selectionDirection: state.selectionDirection || 'none',
            attachments: files,
          },
          edits: new Map(),
          expected: state.value,
          expectedFiles: files,
        };
      }
      if (session.index === 0) return null;
      session.index -= 1;
      return showEntry();
    },

    down(state) {
      if (session === null) return null;
      if (changedOutside(state)) {
        reset();
        return null;
      }
      session.index += 1;
      if (session.index < session.snapshot.length) return showEntry();
      const { draft, snapshot } = session;
      reset();
      return { ...draft, attachments: draft.attachments.slice(), isDraft: true, entryIndex: -1, total: snapshot.length, edited: false };
    },

    noteInput(value) {
      if (session === null || session.index >= session.snapshot.length) return;
      if (value === session.snapshot[session.index].text) session.edits.delete(session.index);
      else session.edits.set(session.index, value);
      session.expected = value;
    },

    recordSuccess(text, submittedScope = current, details = {}) {
      const accepted = store.add(submittedScope, text, details);
      if (scopeKey(submittedScope) === scopeKey(current)) reset();
      return accepted;
    },
  });
}
