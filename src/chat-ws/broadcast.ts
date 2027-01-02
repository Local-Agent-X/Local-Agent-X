// Fan-out + termination over the shared chat-ws state. Split out of
// ./state.ts (2026-09-01): state.ts keeps the data
// (activeChats, clients, run accumulators); this module owns everything
// that SENDS — per-session event fan-out, the active_chats listing,
// broadcast-to-all — plus terminateChat, which lives here because it drives
// the terminal broadcasts.

import type { ServerEvent } from "../types.js";
import { releaseTextBefore, serializeFrame, type GlobalFrame } from "./frames.js";
import { getApprovalManager } from "../approval-manager.js";
import { stopRecoveredTurn, stopTurn } from "../session/turn-lock.js";
import { stopLine } from "../session/turn-order.js";
import { chatOfSession } from "../agency/running-workers.js";
import { isHiddenFromChatLists } from "../memory/synthetic-sessions.js";
import { notifySessionEventObservers, sessionObserved } from "./session-event-observers.js";
import { activeChats, browserClients, clients } from "./state.js";
import { heldOffers, offersAfter } from "./send-now-offer.js";
import { noteSent } from "./connection-log.js";
import { releaseHeldText } from "./held-text.js";

// How long a terminated ActiveChat lingers before its buffer is swept.
// Matches manager.onEvent's natural-`done` sweep (5 min) so a stopped chat
// and a completed one are reclaimed on the same schedule.
const CHAT_SWEEP_DELAY_MS = 5 * 60 * 1000;

// Headless sessions must never reach a browser (their frames would render
// into user chat). eval_ (routes/chat.ts randomId("eval")) is the LIVE case:
// it calls startChat. skill-review-/dream- (background-jobs) are guards only
// — they never startChat and nothing subscribes. Local tuple: skill-review.ts
// cycles via canonical-loop. Exported as the ONE headless-session predicate
// for every chat-facing surface: broadcastToSession here and ops/idle-nudge
// (a background op's completion must never nudge into user chat). Consumers
// import this — never re-declare the prefix list.
//
// Deliberately NARROWER than isHiddenFromChatLists
// (memory/synthetic-sessions.ts): cron- and ide- are absent HERE on purpose.
// A cron job is a USER-SCHEDULED task — its failure must still nudge/notify
// (test/idle-nudge-headless.test.ts pins it) — and ide- chats are live user
// chats over this socket. "Hidden from chat lists" (UI concern, cron
// included) and "never interrupts the user" (this list) are separate
// concerns — do not merge them.
const HEADLESS_SESSION_PREFIXES = ["eval_", "skill-review-", "failure-review-", "dream-", "mail-watch-", "travel-watch-"] as const;
export function isHeadlessSession(sessionId: string): boolean {
  return HEADLESS_SESSION_PREFIXES.some(p => sessionId.startsWith(p));
}

// Backpressure ceiling for droppable delta frames (2026-07-13 audit I2). A
// hung/slow client (frozen tab, saturated mobile link) never drains its
// socket, so ws.send at token rate buffers unboundedly in this process.
// Above this per-socket threshold we skip DELTA-shaped stream/reasoning
// frames only. Replace, terminal (done/error/stopped), and tool events are
// NEVER dropped, so state convergence is preserved. Recovery honesty: a
// client that reconnects/re-subscribes gets the full text via the replay's
// coalesced replace (built from the ActiveChat accumulators). A client that
// is merely SLOW and later drains without reconnecting keeps a hole in the
// live bubble until reload — the 20s op_heartbeat keeps the stuck-stream
// watchdog quiet, so no automatic replay fires for it. Accepted trade:
// buffering >1MB at token rate is pathological, and bounding server memory
// wins; server-side history stays complete regardless.
const BACKPRESSURE_MAX_BUFFERED = 1_000_000;

/** A replaced reply as the clients read it: the page takes `shown`, a phone `text`
 *  (types/server-events.ts). What this process keeps of the turn is the whole of it. */
function asClientsRead(event: ServerEvent): ServerEvent {
  if (event.type !== "stream" || !("replace" in event) || event.sinceError === undefined) return event;
  const { sinceError, ...rest } = event;
  return { ...rest, text: sinceError, shown: event.shown ?? event.text };
}

/** Send one event to everyone who follows the chat. The words said before it go
 *  first, whoever sends it (held-text.ts). */
export function broadcastToSession(sessionId: string, event: ServerEvent): void {
  releaseHeldText(sessionId);
  if (isHeadlessSession(sessionId)) return;
  notifySessionEventObservers(sessionId, event);
  // Delta-shaped stream/reasoning only — the sole event class whose loss the
  // replay replace fully repairs. Everything else must always be sent.
  const droppable =
    (event.type === "stream" || event.type === "reasoning") && !("replace" in event);
  const payload = serializeFrame({ type: "event", sessionId, event: asClientsRead(event) });
  for (const [ws, subs] of clients) {
    if (subs.has(sessionId) && ws.readyState === 1 /* OPEN */) {
      if (droppable && ws.bufferedAmount > BACKPRESSURE_MAX_BUFFERED) continue;
      ws.send(payload);
      noteSent(ws, sessionId, event.type);
    }
  }
  for (const offer of offersAfter(sessionId, event)) broadcastToSession(sessionId, offer);
}

// ── Who can answer a chat's approval card ──
//
// A card is shown to whoever receives the session's events: a browser tab or
// the desktop window (any tab, since the sidebar shows the card's badge for a
// chat the user is not viewing), a socket client subscribed to the session
// (the broker's bridge relaying it to the phone, an IDE session), the phone's
// projection (session-event-observers.ts), or a caller reading the `/api/chat`
// response. With none of those the card has no one to reach, and waiting its
// window for an answer only idles the run: the approval gate parks the call in
// the inbox at once instead (tool-execution/deferred-call.ts attendedRun), as
// it does for a scheduled job. TB2 2026-10-24/29: four `rm -rf` cards in
// sessions driven over the API waited 300 s each and were then refused.
const heldStreams = new Map<string, number>();

/** A caller is reading this session's events over an open response and may
 *  answer a card. Returns the release, idempotent, for the response's end or
 *  close. A caller that will not answer cards does not hold the stream. */
export function holdSessionStream(sessionId: string): () => void {
  heldStreams.set(sessionId, (heldStreams.get(sessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (heldStreams.get(sessionId) ?? 1) - 1;
    if (left > 0) heldStreams.set(sessionId, left); else heldStreams.delete(sessionId);
  };
}

/** Is anyone attached who could answer this session's approval card? */
export function sessionAttended(sessionId: string): boolean {
  if ((heldStreams.get(sessionId) ?? 0) > 0 || sessionObserved(sessionId)) return true;
  for (const [ws, subs] of clients) {
    if (ws.readyState === 1 /* OPEN */ && (browserClients.has(ws) || subs.has(sessionId))) return true;
  }
  return false;
}

/** A chat turn this server is running for `sessionId` whose events nobody
 *  receives. Only a live turn (an ActiveChat not yet done) is judged: a
 *  dispatch outside one (an IDE or MCP caller with its own channel, a test)
 *  keeps its card. */
export function chatUnattended(sessionId: string): boolean {
  const chat = activeChats.get(sessionId);
  return !!chat && !chat.done && !sessionAttended(sessionId);
}

/** The ONE definition of the active_chats listing: live turns minus every
 *  session that must not appear as a chat row. isHiddenFromChatLists is a
 *  strict superset of the headless tuple above (pinned in
 *  test/chat-ws-headless-filter.test.ts) and additionally hides cron- —
 *  scheduled runs surface in the tasks view, and any id listed here makes
 *  the browser mint a sidebar row for it (chat-stream-store-approvals.js
 *  setActiveSidebarSet → ensure()). cron- stays UNfiltered in
 *  broadcastToSession above: hiding the row must not mute the run's events
 *  or its failure nudge. Consumed by broadcastActiveChats AND
 *  connection-setup's on-connect snapshot — the snapshot used to send the
 *  raw map, leaking headless/cron ids to every fresh connection. */
export function listActiveChatIds(): string[] {
  return [...activeChats.keys()].filter(
    id => !activeChats.get(id)!.done && !isHiddenFromChatLists(id),
  );
}

/** The chats an approval card is waiting in, of those a chat list shows. A card
 *  of a worker's waits in the chat that started it: the worker has no row. */
export function listWaitingChatIds(): string[] {
  const chats = new Set(getApprovalManager().waitingSessions().map(chatOfSession));
  return [...chats].filter((id) => !isHiddenFromChatLists(id));
}

/** What each chat is doing now: sent on connect, and when a turn starts or ends or
 *  a card goes up or settles. */
export function activeChatsFrame(): Extract<GlobalFrame, { type: "active_chats" }> {
  return { type: "active_chats", sessionIds: listActiveChatIds(), waitingIds: listWaitingChatIds() };
}

export function broadcastActiveChats(): void {
  const payload = JSON.stringify(activeChatsFrame());
  for (const [ws] of clients) {
    if (ws.readyState === 1 /* OPEN */) {
      ws.send(payload);
    }
  }
}

/** Broadcast a frame to ALL connected WebSocket clients (for agent events
 *  that don't target a specific session). Used by app-tools, autopilot,
 *  routes/apps, routes/settings/* via dynamic import. Returns the number of
 *  OPEN browser tabs that received it — the bridge to the phone gets the
 *  frame too but renders only chat — so callers can surface "(no UI clients
 *  to notify)" hints and a one-shot notice is marked delivered only once a
 *  tab that shows it had it. */
export function broadcastAll(frame: GlobalFrame): number {
  releaseTextBefore(frame);
  const payload = serializeFrame(frame);
  let tabs = 0;
  for (const [ws] of clients) {
    if (ws.readyState === 1 /* OPEN */) {
      ws.send(payload);
      if (browserClients.has(ws)) tabs++;
    }
  }
  return tabs;
}

// A saved chat, a deleted one, a chat started on the phone: every device that
// shows the chat list re-reads it on `chat_list_changed`. A turn saves its chat
// more than once in a few milliseconds, so announcements inside this window go
// out as one frame.
const LIST_CHANGED_COALESCE_MS = 150;
let listChangedTimer: NodeJS.Timeout | null = null;

/** Tell every connected client (tabs, the desktop window, the phone's bridge)
 *  that the chat list changed. Coalesced; the frame carries the send time. */
export function announceChatListChanged(): void {
  if (listChangedTimer) return;
  listChangedTimer = setTimeout(() => {
    listChangedTimer = null;
    broadcastAll({ type: "chat_list_changed", at: Date.now() });
  }, LIST_CHANGED_COALESCE_MS);
  listChangedTimer.unref();
}

export interface TerminateOptions {
  /** Abort the in-flight provider stream + release the turn lock.
   *  `true` for user-initiated stop; `false` for transport-level failures
   *  where the orchestrator has already finished its side of the turn. */
  abort: boolean;
  /** Error message to broadcast before the terminal `done`. Empty string
   *  emits no error event (used by graceful-fail callers that only need
   *  the done). */
  errorMessage: string;
}

/**
 * Single source of truth for "this chat is over." Three former call sites
 * (manager.stopChat, manager.failChat, message-router.handleStop) had near-
 * identical bodies — every fix had to be made in three places. Consolidating
 * here means the next time we change termination semantics (e.g. dedup done,
 * add a reason code), it's one edit.
 *
 * Returns `true` iff the chat was live and we terminated it; `false` if the
 * session was unknown or already done.
 */
export function terminateChat(sessionId: string, opts: TerminateOptions): boolean {
  // What does not run yet: a turn being prepared has no entry here, and those
  // that wait stay queued or end (session/turn-order.ts). Only for the user's own
  // Stop: a dying turn's failChat must not end the one after it.
  if (opts.abort) stopLine(sessionId);
  const chat = activeChats.get(sessionId);
  if (!chat || chat.done) {
    if (opts.abort) {
      stopRecoveredTurn(sessionId); // it has no chat entry
      for (const offer of heldOffers(sessionId)) broadcastToSession(sessionId, offer); // no end of a turn may be told
    }
    return false;
  }

  chat.beforeEnd?.(); // while the reply can still be written to

  if (opts.abort) {
    chat.abortController.abort();
    stopTurn(sessionId); // now: a message right behind the Stop must find the turn stopped
    void abortActiveSelfEditSafe(sessionId);
  }

  // CT-5: buffer the terminal events, don't just broadcast them. The replay
  // buffer is what a late subscriber (reload, reconnect) receives; without
  // error/done in it, a stopped-then-abandoned session replays bare stream
  // deltas with no terminal → phantom "streaming" bubble.
  if (opts.errorMessage) {
    const errorEvent: ServerEvent = { type: "error", message: opts.errorMessage };
    chat.events.push(errorEvent);
    broadcastToSession(sessionId, errorEvent);
  }
  const doneEvent: ServerEvent = {
    type: "done",
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  };
  chat.events.push(doneEvent);
  broadcastToSession(sessionId, doneEvent);
  chat.done = true;
  // CT-5: schedule the sweep, mirroring manager.onEvent's natural-done path,
  // so a stopped chat's ActiveChat + up-to-500-event buffer don't leak
  // forever. Identity-guarded: if a NEW chat re-registered this sessionId in
  // the meantime, leave it alone. (Natural done can't double-schedule — the
  // manager's onEvent drops all events once chat.done is set.)
  const sweep = setTimeout(() => {
    if (activeChats.get(sessionId) === chat) {
      activeChats.delete(sessionId);
      broadcastActiveChats();
    }
  }, CHAT_SWEEP_DELAY_MS);
  sweep.unref();
  broadcastActiveChats();
  return true;
}

// Kill the live self_edit sandbox subprocesses immediately on user stop.
// Without this, abort propagates only through the canonical-loop signal and
// gets picked up at the next sandbox gate hop — leaving the chat marked done
// while claude -p keeps running for minutes inside the worktree.
async function abortActiveSelfEditSafe(sessionId: string): Promise<void> {
  try {
    const { abortActiveSelfEdit } = await import("../self-edit/session-lock.js");
    abortActiveSelfEdit(sessionId);
  } catch {
    // best-effort: lock module unreachable doesn't change terminate semantics
  }
}
