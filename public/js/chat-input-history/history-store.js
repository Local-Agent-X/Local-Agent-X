// In-memory, bounded, user/conversation-scoped store of successful submissions.
// Nothing is persisted and nothing leaves this object.
//
// Integration change (after the frozen baseline): an entry may carry the
// files sent with it (`attachments`), an `id` (a submission is stored once per
// id) and a send time (`at`). A file-only submission (blank text, at least one
// file) is accepted. `records` returns entries with those fields, and
// `replaceScope` rebuilds one scope (the app seeds it from a reloaded chat).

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

// A sent file, as the store keeps it: plain fields only, frozen.
function copyAttachment(file) {
  return Object.freeze({
    name: typeof file.name === 'string' ? file.name : '',
    size: typeof file.size === 'number' ? file.size : 0,
    type: typeof file.type === 'string' ? file.type : '',
    isImage: !!file.isImage,
    url: typeof file.url === 'string' && file.url ? file.url : null,
    localPath: typeof file.localPath === 'string' && file.localPath ? file.localPath : null,
  });
}

function copyAttachments(list) {
  return Object.freeze(Array.isArray(list) ? list.filter((f) => f && typeof f === 'object').map(copyAttachment) : []);
}

function attachmentsKey(list) {
  return JSON.stringify(list.map((f) => [f.name, f.url, f.localPath]));
}

function sameEntry(a, b) {
  return a.text === b.text && attachmentsKey(a.attachments) === attachmentsKey(b.attachments);
}

function recordCopy(entry) {
  return { text: entry.text, attachments: entry.attachments.map((f) => ({ ...f })), id: entry.id, at: entry.at };
}

export function createHistoryStore(options = {}) {
  const maxEntriesPerScope = clampInt(options.maxEntriesPerScope, 1, 1000, DEFAULT_MAX_ENTRIES);
  const maxScopes = clampInt(options.maxScopes, 1, 1000, DEFAULT_MAX_SCOPES);
  const maxEntryLength = clampInt(options.maxEntryLength, 1, 1_000_000, DEFAULT_MAX_ENTRY_LENGTH);

  // Map insertion order doubles as least-recently-used order.
  const scopes = new Map();

  function add(scope, text, details = {}) {
    const key = scopeKey(scope);
    if (key === null || typeof text !== 'string' || text.length > maxEntryLength) return false;
    const attachments = copyAttachments(details && details.attachments);
    if (isBlank(text) && attachments.length === 0) return false;
    const id = details && typeof details.id === 'string' && details.id ? details.id : null;
    const at = details && Number.isFinite(details.at) ? details.at : null;
    const record = scopes.get(key) || { userId: scope.userId, entries: [] };
    scopes.delete(key);
    scopes.set(key, record);
    const entry = Object.freeze({ text, attachments, id, at });
    const seen = id !== null && record.entries.some((e) => e.id === id);
    const last = record.entries[record.entries.length - 1];
    if (!seen && !(last && sameEntry(last, entry))) {
      record.entries.push(entry);
      if (record.entries.length > maxEntriesPerScope) {
        record.entries.splice(0, record.entries.length - maxEntriesPerScope);
      }
    }
    while (scopes.size > maxScopes) scopes.delete(scopes.keys().next().value);
    return true;
  }

  return Object.freeze({
    limits: Object.freeze({ maxEntriesPerScope, maxScopes, maxEntryLength }),

    add,

    entries(scope) {
      const key = scopeKey(scope);
      const record = key === null ? undefined : scopes.get(key);
      return record ? record.entries.map((e) => e.text) : [];
    },

    records(scope) {
      const key = scopeKey(scope);
      const record = key === null ? undefined : scopes.get(key);
      return record ? record.entries.map(recordCopy) : [];
    },

    replaceScope(scope, list) {
      const key = scopeKey(scope);
      if (key === null) return;
      scopes.delete(key);
      for (const item of Array.isArray(list) ? list : []) {
        if (item) add(scope, item.text, item);
      }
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
