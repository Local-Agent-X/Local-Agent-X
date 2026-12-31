import type { ServerContext } from "../../../server-context.js";
import type { ServerEvent, Session } from "../../../types.js";
import { createLogger } from "../../../logger.js";
import { detachRetryContext } from "../../../retry-context.js";
import { takeBoundFolder } from "../../../session/project-folder.js";
import { hasActiveTurn } from "../../../session/turn-lock.js";

const logger = createLogger("routes.chat.run-turn");

/** A folder a tool bound the chat to during the turn becomes the session's (session/project-folder.ts). */
function keepBoundFolder(session: Session, ctx: ServerContext): void {
  const folder = takeBoundFolder(session.id);
  if (folder && session.folder !== folder) { session.folder = folder; void ctx.saveSession(session); }
}

/** The "after each chat" sync interval: a turn that ran is the only thing that pushes when a chat ends. */
function queueAfterChatSync(ctx: ServerContext): void {
  try { ctx.agentSync.onChatEnd(); } catch (e) { logger.warn(`[sync] after-chat push not queued: ${(e as Error).message}`); }
}

/** What a turn had set up by the time it ended. */
interface EndedTurn {
  sessionId: string;
  session: Session;
  ctx: ServerContext;
  emitSse: (event: ServerEvent) => void;
  releaseTurnLock: () => void;
  lockHeld: boolean;
  onEventInstalled: boolean;
  runtimeInstalled: boolean;
  retryCtxAttached: boolean;
  doneEmitted: boolean;
  /** This turn's own ActiveChat entry; undefined when it never registered one. */
  chatToken: AbortController | undefined;
  /** The model the turn was sent to, when it was sent the whole chat (not a
   *  capped number of messages); undefined when it never got that far. */
  ranOn?: { provider: string; model: string };
}

/** The chat is idle now: the summary its next messages will need is written
 *  while nobody waits for it (agent-request/prepare-request/summary-while-idle.ts),
 *  and a local model reads the opening of the next message (opening-while-idle.ts). */
async function summarizeAhead({ sessionId, session, lockHeld, ranOn }: EndedTurn): Promise<void> {
  if (!ranOn || !lockHeld || hasActiveTurn(sessionId)) return;
  try {
    const { writeSummaryWhileIdle } = await import("../../../agent-request/prepare-request/summary-while-idle.js");
    writeSummaryWhileIdle(session, ranOn);
  } catch (e) { logger.warn(`[chat] summary not started ahead: ${(e as Error).message}`); }
  try {
    const { readOpeningWhileIdle } = await import("../../../agent-request/prepare-request/opening-while-idle.js");
    readOpeningWhileIdle(session, ranOn);
  } catch (e) { logger.warn(`[chat] next opening not read ahead: ${(e as Error).message}`); }
}

/** Give back what the turn held, however it ended, and leave no client waiting on it. */
export async function windDownTurn(turn: EndedTurn): Promise<void> {
  const { sessionId, session, ctx, emitSse, doneEmitted, chatToken } = turn;
  // A folder bound during the turn (only a turn that ran could) is kept before the lock goes.
  if (turn.lockHeld) {
    try { keepBoundFolder(session, ctx); } catch (e) { logger.warn(`[chat] the folder bound in ${sessionId.slice(0, 16)} was not kept: ${(e as Error).message}`); }
    turn.releaseTurnLock();
    queueAfterChatSync(ctx);
  }
  if (turn.onEventInstalled) ctx.setActiveOnEvent(sessionId, undefined);
  if (turn.runtimeInstalled) ctx.setActiveRuntime(sessionId, undefined);
  if (turn.retryCtxAttached) detachRetryContext(sessionId);
  ctx.setActiveBrowserSessionId("default");
  try {
    const { clearSessionAllowedTools } = await import("../../../session/policy.js");
    clearSessionAllowedTools(sessionId);
  } catch {}
  if (!doneEmitted) {
    // Final safety net. Reach BOTH channels so neither an HTTP client
    // nor a WS subscriber is left hanging if we crashed before the
    // wrappedOnEvent path got to emit done.
    emitSse({ type: "done", usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } } as ServerEvent);
    try { ctx.chatWs.failChat(sessionId, "Chat ended unexpectedly."); } catch {}
  } else if (chatToken) {
    // Orphaned-ActiveChat net (2026-07-13 audit skeptic finding). When a
    // throw lands AFTER startChat registered this turn's entry — e.g.
    // installEventWiring's augmentSystemPrompt, or runCanonicalChat — the
    // catch's emitTurnError terminates the turn via broadcast ONLY, never
    // through the entry's onEvent, so the entry's done flag stays false and
    // the !doneEmitted net above is skipped. The orphan then lives forever:
    // its replay buffer serves stale state to every future subscriber, the
    // next turn's startChat warns about overwriting it, and its heartbeat
    // interval spins indefinitely. failChatIfCurrent → terminateChat
    // (abort:false) buffers the terminal done into the replay buffer
    // (emitTurnError's done was broadcast-only) and marks the entry done;
    // empty errorMessage adds no error bubble beyond what emitTurnError
    // already sent, and the client's done handling is idempotent. No-op
    // when the turn already delivered done through onEvent. The token guard
    // (skeptic round 2) covers the wedge clobber: if this turn hung past
    // the 5s force-release and a successor's startChat overwrote the map
    // entry, a bare failChat here would mark the SUCCESSOR's live entry
    // done mid-stream — failChatIfCurrent refuses unless the entry is
    // still this turn's own.
    try { ctx.chatWs.failChatIfCurrent(sessionId, chatToken, ""); } catch {}
  }
  await summarizeAhead(turn);
}
