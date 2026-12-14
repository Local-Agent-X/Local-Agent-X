// In-memory, bounded, user/conversation-scoped store of successful submissions.
// Nothing is persisted and nothing leaves this object.

const BLANK = /^[\s​-‍⁠﻿]*$/u;

const DEFAULT_MAX_ENTRIES = 50;
const DEFAULT_MAX_SCOPES = 20;
const DEFAULT_MAX_ENTRY_LENGTH = 20000;

export function isValidScope(scope) {
  return (
    scope !== null &&
    typeof scope === 'object' &&
    typeof scope.userId === 'string' &&
    scope.userId !== '' &&
    typeof scope.conversationId === 'string' &&
    scope.conversationId !== ''
  );
}

export function scopeKey(scope) {
  return isValidScope(scope) ? JSON.stringify([scope.userId, scope.conversationId]) : null;
}

export function isBlank(text) {
  return typeof text !== 'string' || BLANK.test(text);
}

function clampInt(value, min, max, fallback) {
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function createHistoryStore(options = {}) {
  const maxEntriesPerScope = clampInt(options.maxEntriesPerScope, 1, 1000, DEFAULT_MAX_ENTRIES);
  const maxScopes = clampInt(options.maxScopes, 1, 1000, DEFAULT_MAX_SCOPES);
  const maxEntryLength = clampInt(options.maxEntryLength, 1, 1_000_000, DEFAULT_MAX_ENTRY_LENGTH);

  // Map insertion order doubles as least-recently-used order.
  const scopes = new Map();

  return Object.freeze({
    limits: Object.freeze({ maxEntriesPerScope, maxScopes, maxEntryLength }),

    add(scope, text) {
      const key = scopeKey(scope);
      if (key === null || isBlank(text) || text.length > maxEntryLength) return false;
      const record = scopes.get(key) || { userId: scope.userId, entries: [] };
      scopes.delete(key);
      scopes.set(key, record);
      if (record.entries[record.entries.length - 1] !== text) {
        record.entries.push(text);
        if (record.entries.length > maxEntriesPerScope) {
          record.entries.splice(0, record.entries.length - maxEntriesPerScope);
        }
      }
      while (scopes.size > maxScopes) scopes.delete(scopes.keys().next().value);
      return true;
    },

    entries(scope) {
      const key = scopeKey(scope);
      const record = key === null ? undefined : scopes.get(key);
      return record ? record.entries.slice() : [];
    },

    clearScope(scope) {
      const key = scopeKey(scope);
      if (key !== null) scopes.delete(key);
    },

    clearUser(userId) {
      for (const [key, record] of scopes) {
        if (record.userId === userId) scopes.delete(key);
      }
    },

    clearAll() {
      scopes.clear();
    },

    get scopeCount() {
      return scopes.size;
    },
  });
}
