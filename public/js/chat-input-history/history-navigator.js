// DOM-free state machine for browsing a scope's history with Up/Down.

import { isValidScope, scopeKey } from './history-store.js';

function copyScope(scope) {
  return isValidScope(scope)
    ? Object.freeze({ userId: scope.userId, conversationId: scope.conversationId })
    : null;
}

export function createHistoryNavigator({ store, scope = null } = {}) {
  if (!store || typeof store.entries !== 'function' || typeof store.add !== 'function') {
    throw new TypeError('createHistoryNavigator requires a history store');
  }

  let current = copyScope(scope);
  // While browsing: { snapshot, index, draft, edits, expected }.
  // snapshot is a private copy (oldest -> newest), index points into it,
  // draft is the exact pre-browsing input state, edits holds per-entry
  // unsent edits, and expected is the value this machine last showed.
  let session = null;

  function reset() {
    session = null;
  }

  function showEntry() {
    const { snapshot, index, edits } = session;
    const value = edits.has(index) ? edits.get(index) : snapshot[index];
    session.expected = value;
    return {
      value,
      selectionStart: value.length,
      selectionEnd: value.length,
      selectionDirection: 'none',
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

    up(state) {
      if (current === null) return null;
      if (session !== null && state.value !== session.expected) reset();
      if (session === null) {
        const snapshot = store.entries(current);
        if (snapshot.length === 0) return null;
        session = {
          snapshot,
          index: snapshot.length,
          draft: {
            value: state.value,
            selectionStart: state.selectionStart,
            selectionEnd: state.selectionEnd,
            selectionDirection: state.selectionDirection || 'none',
          },
          edits: new Map(),
          expected: state.value,
        };
      }
      if (session.index === 0) return null;
      session.index -= 1;
      return showEntry();
    },

    down(state) {
      if (session === null) return null;
      if (state.value !== session.expected) {
        reset();
        return null;
      }
      session.index += 1;
      if (session.index < session.snapshot.length) return showEntry();
      const { draft, snapshot } = session;
      reset();
      return { ...draft, isDraft: true, entryIndex: -1, total: snapshot.length, edited: false };
    },

    noteInput(value) {
      if (session === null || session.index >= session.snapshot.length) return;
      if (value === session.snapshot[session.index]) session.edits.delete(session.index);
      else session.edits.set(session.index, value);
      session.expected = value;
    },

    recordSuccess(text, submittedScope = current) {
      const accepted = store.add(submittedScope, text);
      if (scopeKey(submittedScope) === scopeKey(current)) reset();
      return accepted;
    },
  });
}
