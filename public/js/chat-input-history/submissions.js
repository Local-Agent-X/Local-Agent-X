// Messages this page sent that the server has not yet confirmed.
//
// A message becomes recallable history only when the server says it took it,
// by the id the page sent it under: `message_accepted` for a chat message (the
// WebSocket frame or the /api/chat body), `inject_queued` / `inject_consumed`
// for a message typed while a turn ran. Writing to the socket, drawing the
// bubble, another device's `user_message`, a replayed frame or the end of the
// stream prove nothing and record nothing. Each id is recorded at most once.
// A send that ends without that word (the turn ended, the HTTP stream closed,
// an inject went unanswered) failed: its text goes back to its chat's box, so
// a refused or lost message is never silently dropped.
//
// Integration code (not part of the frozen baseline).

import { scopeKey } from './history-store.js';
import { resendable } from './history-source.js';

const INJECT_ACK_MS = 15_000;

/**
 * @param {object} deps
 * @param {(scope, text, details) => void} deps.record   store an accepted message in its scope
 * @param {(scope, record) => void} deps.recordInject    keep an accepted inject recallable
 * @param {(submission) => void} deps.restore            put a failed message back in its box
 * @param {(scope) => boolean} deps.isLive               the scope's account is current and its chat exists
 */
export function createSubmissions(deps) {
  const pending = new Map(); // id -> submission

  function drop(id) {
    const sub = pending.get(id);
    if (!sub) return null;
    pending.delete(id);
    if (sub.timer) clearTimeout(sub.timer);
    return sub;
  }

  /**
   * Starts waiting for the server's word on one message.
   * @param {{ id: string, kind: 'chat'|'inject', scope: object, text: string,
   *   attachments?: Array, row?: object, at?: number, fromApp?: boolean }} sub
   */
  function begin(sub) {
    if (!sub || typeof sub.id !== 'string' || !sub.id || pending.has(sub.id)) return false;
    const entry = { ...sub, attachments: Array.isArray(sub.attachments) ? sub.attachments.slice() : [], timer: null };
    if (entry.row) entry.row._noRecall = true;
    pending.set(entry.id, entry);
    // The server answers an inject frame as it reads it; silence means it never arrived.
    if (entry.kind === 'inject') entry.timer = setTimeout(() => fail(entry.id), INJECT_ACK_MS);
    return true;
  }

  /** The server took message `id` in chat `sessionId`. True when it was ours and is now recorded. */
  function accepted(sessionId, id, opts = {}) {
    if (opts.replay) return false;
    const sub = pending.get(id);
    if (!sub || sub.scope.conversationId !== sessionId) return false;
    drop(id);
    // Its account or chat went away while the answer was on its way: nothing to record into.
    if (!deps.isLive(sub.scope)) return false;
    if (sub.fromApp) return true;
    if (sub.row) delete sub.row._noRecall;
    const details = { attachments: resendable(sub.attachments), id: sub.id, at: sub.at };
    deps.record(sub.scope, sub.text, details);
    if (sub.kind === 'inject') deps.recordInject(sub.scope, { text: sub.text, ...details });
    return true;
  }

  /** The send ended. Without the server's word it failed; true when it did. */
  function settle(id) {
    return pending.has(id) ? fail(id) : false;
  }

  function fail(id) {
    const sub = drop(id);
    if (!sub) return false;
    if (!sub.fromApp && deps.isLive(sub.scope)) deps.restore(sub);
    return true;
  }

  return Object.freeze({
    begin,
    accepted,
    settle,

    /** A chat was deleted or removed: its answers, late or not, record nothing. */
    dropScope(scope) {
      const key = scopeKey(scope);
      for (const sub of [...pending.values()]) if (scopeKey(sub.scope) === key) drop(sub.id);
    },

    dropAll() {
      for (const id of [...pending.keys()]) drop(id);
    },

    has(id) {
      return pending.has(id);
    },

    get size() {
      return pending.size;
    },
  });
}
