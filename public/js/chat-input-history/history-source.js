// Where a chat's recallable history comes from when a browse starts.
//
// The chat's own user rows (activeChat.messages: loaded from the server, or
// from the page's cache, and the rows this page sent) are the history, so it
// is per chat and survives a reload. A row this page sent counts only once the
// server took it: until then it carries `_noRecall` (submissions.js), and that
// flag is kept in the page's cache (app-state.js saveChats), so a message that
// was refused never becomes recallable after a reload either. Messages typed
// while a turn ran (injects) never get a user row of their own, so the ones
// the server took are kept here, per scope, for this page's lifetime.
//
// Integration code (not part of the frozen baseline).

import { scopeKey } from './history-store.js';

const MAX_EXTRAS = 50;

/** A sent file the server can still read: uploaded (`url`) or on this computer (`localPath`). */
export function resendable(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((f) => f && (f.url || f.localPath))
    .map((f) => ({
      name: f.name || '', size: f.size || 0, type: f.type || '', isImage: !!f.isImage,
      url: f.url || null, localPath: f.localPath || null,
    }));
}

/**
 * @param {object} env
 * @param {(chatId: string) => Array|null} env.chatMessages  the chat's rows, oldest first
 * @param {(content: string) => string} env.typed  a row's text without the "Attached files" preamble
 * @param {(row: object) => Array|undefined} env.rowAttachments  a row's files as the renderer reads them
 */
export function createHistorySource(env) {
  const extras = new Map(); // scopeKey -> [{ text, attachments, id, at }]

  function fromRows(rows) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.role !== 'user' || typeof row.content !== 'string' || row._noRecall) continue;
      const text = env.typed(row.content);
      const attachments = resendable(env.rowAttachments(row));
      if (!text && attachments.length === 0) continue;
      out.push({
        text, attachments,
        id: typeof row._clientMessageId === 'string' ? row._clientMessageId : null,
        at: Number.isFinite(row.timestamp) ? row.timestamp : null,
      });
    }
    return out;
  }

  /** Everything recallable in `scope`, oldest first. */
  function recordsFor(scope) {
    const rows = fromRows(env.chatMessages(scope.conversationId));
    const ids = new Set(rows.map((r) => r.id).filter(Boolean));
    const kept = (extras.get(scopeKey(scope)) || []).filter((e) => !ids.has(e.id));
    if (kept.length === 0) return rows;
    const all = rows.concat(kept);
    // Interleave by send time when every entry has one; otherwise rows, then extras.
    if (all.every((r) => r.at !== null)) all.sort((a, b) => a.at - b.at);
    return all;
  }

  return Object.freeze({
    recordsFor,

    /** An inject the server took: recallable in its scope from now on. */
    addExtra(scope, record) {
      const key = scopeKey(scope);
      if (key === null) return;
      const list = extras.get(key) || [];
      list.push(record);
      if (list.length > MAX_EXTRAS) list.splice(0, list.length - MAX_EXTRAS);
      extras.set(key, list);
    },

    forgetScope(scope) {
      const key = scopeKey(scope);
      if (key !== null) extras.delete(key);
    },

    forgetAll() {
      extras.clear();
    },
  });
}
