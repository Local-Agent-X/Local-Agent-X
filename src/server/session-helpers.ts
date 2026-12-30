import { keepOnlyFromSource, sessionOutputSource } from "../security/secrets/index.js";
import { join } from "node:path";
import type { SessionStore, MemoryIndex } from "../memory/index.js";
import type { Session } from "../types.js";
import { markAppWritten } from "../harness-rows.js";
import { messageProvenance, recordMessageProvenance } from "../memory/session-message-provenance.js";
import { setSessionProject } from "../session/project.js";
import { isSyntheticSessionId } from "../memory/synthetic-sessions.js";
import { isListedChat } from "../session/remove.js";
import { hasActiveTurn, onTurnRelease } from "../session/turn-lock.js";

import { createLogger } from "../logger.js";
const logger = createLogger("server.session-helpers");

export interface SessionHelpers {
  sessions: Map<string, Session>;
  getOrCreateSession: (id: string) => Session;
  /**
   * Queue a session write. Returns a Promise that resolves when the write
   * (cache update + disk + memory index) has finished. Callers may
   * fire-and-forget by ignoring the return value. The next turn that
   * needs to read this session should `await flushSession(id)` first.
   */
  saveSession: (session: Session) => Promise<void>;
  /**
   * Wait for any pending write for this session to complete. No-op if
   * nothing is queued. Call this at the start of a request that depends
   * on the prior turn's bytes being durable (cache + disk).
   *
   * Invariant: any reader that consumes `session.messages` as the committed
   * transcript MUST `await flushSession(id)` first. The bridge writer
   * (canonical-run.ts:persistTurnState) assigns `session.messages` and then
   * `saveSession`s in one synchronous stretch, so awaiting the queued write
   * guarantees the assignment has landed. Skipping this reintroduces the
   * 2026-05-19 hazard: a fast next-turn / inject / compaction read the stale
   * cache (or stale disk bytes after LRU eviction) before the bridge flushed,
   * reordering or dropping the latest turn.
   */
  flushSession: (id: string) => Promise<void>;
  /**
   * Forget the cached copy of an erased session, so a tab still showing it
   * can't save it back to disk (session/remove.ts). Await flushSession first.
   */
  dropSession: (id: string) => void;
  /**
   * Add a row the app writes into an existing chat outside any turn of it: a
   * worker's completion, a personal agent's report, who asked it for what.
   * Waits out a turn the chat is running (that turn saves from its own copy,
   * which would drop a row written under it), then goes through the cache and
   * saveSession like a turn's own save, so the row survives the chat's next
   * turn and every open window re-reads the chat. Marked as the app's
   * (harness-rows.ts markAppWritten): no gate reads it as the agent's words.
   * Nothing for a chat that does not exist.
   */
  appendAssistantRow: (id: string, content: string) => void;
  /**
   * The same, for a row that must be there once whatever crashes on the way (a
   * restart's report): a chat that already holds `rowId` is left as it is.
   * Resolves true when the row is in the chat's log on disk. False for a chat
   * that is gone, or that the user deleted, which this never brings back: the
   * caller tells them elsewhere.
   */
  appendAssistantRowOnce: (id: string, content: string, rowId: string) => Promise<boolean>;
}

export function createSessionHelpers(deps: {
  sessionStore: SessionStore;
  memoryIndex: MemoryIndex;
  dataDir: string;
  maxCached: number;
  /** A chat the lists show was written: every device re-reads its chat list. */
  onListedChatSaved?: () => void;
}): SessionHelpers {
  const { sessionStore, memoryIndex, dataDir, maxCached, onListedChatSaved } = deps;
  const sessions = new Map<string, Session>();
  const writeQueues = new Map<string, Promise<void>>();

  function getOrCreateSession(id: string): Session {
    let s = sessions.get(id);
    if (s) { sessions.delete(id); sessions.set(id, s); return s; }
    s = sessionStore.load(id) ?? undefined;
    if (s) {
      // Seed the in-memory project map from the durable field so agent_*
      // spawns auto-scope even on a cold session (heartbeat/scheduled runs
      // that never replay an incoming msg.projectId). The map is a cache of
      // this field; the chat turn refreshes it from the live request.
      if (s.projectId) setSessionProject(s.id, s.projectId);
      sessions.set(id, s); if (sessions.size > maxCached) sessions.delete(sessions.keys().next().value!); return s;
    }
    s = { id, title: "New Chat", messages: [], createdAt: Date.now(), updatedAt: Date.now() };
    sessions.set(id, s); if (sessions.size > maxCached) sessions.delete(sessions.keys().next().value!); return s;
  }

  function saveSession(session: Session): Promise<void> {
    const prev = writeQueues.get(session.id) ?? Promise.resolve();
    const next = prev.then(async () => {
      sessions.set(session.id, session);
      sessionStore.save(session);
      if (isListedChat(session)) onListedChatSaved?.();
      memoryIndex.markDirty();
      try { await indexSessionIncrementally(session); } catch (e) { logger.warn(`[memory] Incremental index failed:`, (e as Error).message); }
    }).catch(e => logger.error(`[session] Save failed:`, e));
    writeQueues.set(session.id, next);
    next.finally(() => { if (writeQueues.get(session.id) === next) writeQueues.delete(session.id); });
    return next;
  }

  async function flushSession(id: string): Promise<void> {
    const pending = writeQueues.get(id);
    if (pending) await pending;
  }

  // After a save, (re)index the session file through the one session-chunk
  // builder — the same chunks, provenance and path the sync pass writes.
  // Idempotent: only an exchange whose text is new is embedded, and an
  // unchanged one only has its metadata refreshed. This used to pair and
  // date the session itself and write each new exchange a second time under
  // a virtual session-live/ path.
  async function indexSessionIncrementally(session: Session): Promise<void> {
    if (isSyntheticSessionId(session.id)) return;
    const { buildSessionChunks } = await import("../memory/chunking.js");
    const path = join(dataDir, "sessions", session.id + ".jsonl");
    const chunks = buildSessionChunks(path, session.id);
    if (chunks.length === 0) return;
    const r = await memoryIndex.indexChunksIdempotent(chunks, path, "session");
    if (r.added > 0) logger.info(`[memory-live] Indexed ${r.added} new chunks (session ${session.id})`);
  }

  function dropSession(id: string): void {
    sessions.delete(id);
    keepOnlyFromSource(sessionOutputSource(id), new Set());
  }

  /** Puts the row `rowFor` makes in the chat once no turn runs on it and no
   *  save of it is under way; null adds none. */
  async function addRowWhenQuiet(id: string, rowFor: (session: Session) => Session["messages"][number] | null): Promise<void> {
    // Asked again after the save is waited for: a turn can take the chat then,
    // and what it saves would be written over the row, or around it.
    do {
      // Deferred a macrotask, as sendAppMessageWhenIdle does: the release
      // callbacks run while the turn still holds the slot.
      while (hasActiveTurn(id)) await new Promise<void>((resolve) => { onTurnRelease(id, () => { setImmediate(resolve); }); });
      await flushSession(id);
    } while (hasActiveTurn(id));
    const session = sessions.get(id) ?? sessionStore.load(id);
    const row = session && rowFor(session);
    if (!session || !row) return;
    // The copy a turn starting before the save would take.
    sessions.set(id, session);
    session.messages.push(row);
    session.updatedAt = Date.now();
    await saveSession(session);
  }

  function appendAssistantRow(id: string, content: string): void {
    addRowWhenQuiet(id, () => markAppWritten({ role: "assistant", content }))
      .catch((e) => logger.warn(`[session] row for ${id} not written: ${(e as Error).message}`));
  }

  const holdsRow = (session: Session | null, rowId: string): boolean =>
    session?.messages.some((m) => messageProvenance(m)?.id === rowId) ?? false;

  async function appendAssistantRowOnce(id: string, content: string, rowId: string): Promise<boolean> {
    let listed = false;
    await addRowWhenQuiet(id, (session) => {
      listed = isListedChat(session);
      if (!listed || holdsRow(session, rowId)) return null;
      const row = markAppWritten({ role: "assistant", content });
      recordMessageProvenance(row, { id: rowId });
      return row;
    });
    // A save that failed is only logged (saveSession), so the log itself is asked.
    return listed && holdsRow(sessionStore.load(id), rowId);
  }

  return { sessions, getOrCreateSession, saveSession, flushSession, dropSession, appendAssistantRow, appendAssistantRowOnce };
}
