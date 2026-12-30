/**
 * The one line a chat's messages stand in until a turn takes them up, in the
 * order they came, whichever way they came: typed, a slash command, an HTTP
 * post, a messaging channel, the app itself.
 *
 * A message takes its place the moment it arrives (joinLine), before anything
 * about it is awaited. With nobody ahead its turn starts at once, and replaces a
 * turn that runs already (turn-lock.ts). Otherwise it waits in the chat's queue
 * (agent-loop/inject-queue.ts), among the messages typed meanwhile: those are
 * read by the turn ahead of them, a turn of its own waits until it is the
 * oldest and nothing runs (startNext).
 *
 * A spoken turn stands in no line: the person is on the call and hears silence
 * for as long as it would wait. It takes the slot over at once
 * (server/voice-turn-guard.ts), ahead of what is queued, on purpose.
 *
 * A place always ends. The owner's Stop ends the turns that have not begun to
 * run, each its own (stopLine): a Stop never reaches a message sent after it.
 * What they typed is held back until they write again (ownerWrites); a notice of
 * the app, a worker or a caller runs without it. A turn that is not ready to run
 * after PREPARATION_MAX_MS is given up.
 */
import {
  dropWaitingTurn, hasInjects, isAnythingWaiting, opConsumesInjects, pushWaitingTurn, stopQueuedInjects,
  takeBackHeld, takeOldestWaiting, type InjectItem, type WaitingTurn,
} from "../agent-loop/inject-queue.js";
import { createLogger } from "../logger.js";
import { readOp } from "../ops/op-store.js";
import {
  clearChatHandlerPending, hasChatHandlerPending, hasGivenChatBack, listOpsForSession, markChatHandlerPending, onChatHandlersDone, onSessionOpOver,
} from "../ops/session-bridge.js";
import { hasActiveTurn, onTurnRelease } from "./turn-lock.js";

const logger = createLogger("session.turn-order");

/** Longest a turn is prepared: its own summary of a long chat, by a slow local
 *  model, is the longest step. Past it, something in it hangs. */
export const PREPARATION_MAX_MS = 10 * 60_000;
/** What ending a turn that did not start may take: a compact it waits out, the turn ahead's save. */
const ENDING_MAX_MS = 3 * 60_000;

/** Why a turn that had its place never ran. */
export class TurnNotStarted extends Error {
  constructor(
    readonly why: "stopped" | "took too long",
    /** It was being prepared; false, it still waited for those ahead. */
    readonly wasItsMove: boolean,
  ) {
    super(why === "stopped" ? "This turn was stopped before it started." : `This message could not be prepared within ${PREPARATION_MAX_MS / 60_000} minutes. Send it again.`);
    this.name = "TurnNotStarted";
  }
}

export interface PlaceInLine {
  /** Settles when it is this turn's move. */
  myTurn(): Promise<void>;
  /** The outcome of `work`, a step before the turn runs; left alone when the turn is given up meanwhile. */
  prepare<T>(work: Promise<T>): Promise<T>;
  /** Throws once the turn is given up. */
  stillWanted(): void;
  /** The turn holds the slot now, which says for itself that the chat is busy. */
  tookSlot(): void;
  /** The turn runs: a Stop reaches it as the chat's running turn from here on. */
  running(): void;
  /** The turn ended, or never came. Safe to call again. */
  left(): void;
}

export interface JoinOptions {
  /** It was taken from the head of the line just now. */
  first?: true;
  /** The owner sees it wait in the chat like any message they typed: a Stop
   *  holds it back, to go with their next one. Without it, a Stop ends it. */
  staysBehindStop?: true;
  /** The id its client knows it by, and what to do once its move comes after a
   *  wait: the client is told that it waits, so also that it does no longer. */
  id?: string;
  onMoveAfterWait?: () => void;
  /** Its caller's own way to stop it, beside the owner's. */
  stopWith?: AbortSignal;
}

/** The turns that have a place and do not run yet, per chat. */
const places = new Map<string, Set<{ stop(): boolean }>>();

export function joinLine(sessionId: string, { first, staysBehindStop, id, onMoveAfterWait, stopWith }: JoinOptions = {}): PlaceInLine {
  const givenUp = new AbortController();
  let pending = false, itsMove = false, over = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let begin = () => {};
  const begun = new Promise<void>((resolve) => { begin = resolve; });

  const giveUp = (why: TurnNotStarted["why"]) => { if (!over) givenUp.abort(new TurnNotStarted(why, itsMove)); };
  const place = { stop: () => { if (!itsMove && staysBehindStop) return false; giveUp("stopped"); return true; } };
  const notPending = () => { if (pending) { pending = false; clearChatHandlerPending(sessionId); } };
  const stoppedByCaller = () => giveUp("stopped");
  const running = () => {
    clearTimeout(deadline);
    stopWith?.removeEventListener("abort", stoppedByCaller);
    const line = places.get(sessionId);
    line?.delete(place);
    if (line?.size === 0) places.delete(sessionId);
  };
  const left = () => {
    if (over) return;
    over = true;
    running();
    dropWaitingTurn(sessionId, waiting);
    notPending();
  };
  const start = () => {
    if (over) return;
    itsMove = pending = true;
    markChatHandlerPending(sessionId);
    deadline = setTimeout(() => {
      giveUp("took too long");
      // Whoever holds the place gives it back as it ends. One that hangs in that too loses it.
      deadline = setTimeout(left, ENDING_MAX_MS);
      deadline.unref?.();
    }, PREPARATION_MAX_MS);
    deadline.unref?.();
    begin();
  };
  const waiting: WaitingTurn = { ...(id !== undefined ? { id } : {}), start: () => { start(); onMoveAfterWait?.(); }, staysBehindStop: () => staysBehindStop === true };

  if (stopWith?.aborted) stoppedByCaller();
  else stopWith?.addEventListener("abort", stoppedByCaller, { once: true });
  const line = places.get(sessionId) ?? new Set();
  places.set(sessionId, line.add(place));
  if (first || !isLineBusy(sessionId)) start();
  else {
    pushWaitingTurn(sessionId, waiting);
    startNextWhenFree(sessionId);
  }

  const prepare = <T>(work: Promise<T>): Promise<T> => {
    const { signal } = givenUp;
    if (signal.aborted) { void work.catch(() => {}); return Promise.reject(signal.reason as Error); }
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason as Error);
      signal.addEventListener("abort", stop, { once: true });
      work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
  };
  return { myTurn: () => prepare(begun), prepare, stillWanted: () => givenUp.signal.throwIfAborted(), tookSlot: notPending, running, left };
}

/** Whether a message sent now has others ahead of it that no turn has taken up. */
export function isLineBusy(sessionId: string): boolean {
  return hasChatHandlerPending(sessionId) || isAnythingWaiting(sessionId);
}

/** The owner's Stop, for all that does not run yet: what is being prepared, or
 *  waits with somebody waiting on it, ends; what they typed is held back until
 *  they send something more. True when it ended a turn. */
export function stopLine(sessionId: string): boolean {
  const waited = [...places.get(sessionId) ?? []];
  stopQueuedInjects(sessionId);
  return waited.filter((place) => place.stop()).length > 0;
}

/** The owner sends something: what their Stop held back goes with it, ahead of
 *  it. Called before the message takes its place. */
export function ownerWrites(sessionId: string): void {
  if (takeBackHeld(sessionId)) startNextWhenFree(sessionId);
}

/** Starts a turn with a queued message (chat-ws/inject-router.ts). */
interface QueuedMessageStarter {
  canStart(): boolean;
  start(sessionId: string, message: InjectItem, place: PlaceInLine): void;
}
let messageStarter: QueuedMessageStarter | undefined;
export function setQueuedMessageStarter(starter: QueuedMessageStarter): void { messageStarter = starter; }

/** Whether this op reads the chat's queue. A background worker of the chat
 *  does not. One whose record cannot be read is taken to. */
export function drainsQueue(opId: string): boolean {
  if (hasGivenChatBack(opId)) return false;
  const type = readOp(opId)?.type;
  return type === undefined || opConsumesInjects(type);
}

/**
 * What waits is taken up by the running turn, message by message, at its next
 * step. What is left when nothing runs any more starts a turn of its own, the
 * oldest first: when the lock is released, or, for a turn still being prepared,
 * when it came to nothing. With only an op live, its end is what to wait for.
 *
 * One callback per message that waits; those that find the queue empty stand
 * down, and those that find a turn on its way ask again when it ends, since it
 * may fail before it read anything.
 *
 * Deferred one macrotask, because release is exactly when a REPLACEMENT turn
 * acquires: tryAcquireOrReplace awaits the released turn's completion promise,
 * and promise continuations are microtasks, so they all run first and the check
 * below sees the replacement rather than starting a turn beside it.
 */
export function startNextWhenFree(sessionId: string): void {
  const next = () => { setImmediate(() => startNext(sessionId)); };
  if (hasActiveTurn(sessionId)) onTurnRelease(sessionId, next);
  else if (hasChatHandlerPending(sessionId)) onChatHandlersDone(sessionId, next);
  else if (listOpsForSession(sessionId).some(drainsQueue)) onSessionOpOver(sessionId, next);
  else next();
}

function startNext(sessionId: string): void {
  // Runs from setImmediate, so it is its own error boundary.
  try {
    if (!isAnythingWaiting(sessionId)) return;
    if (hasActiveTurn(sessionId) || hasChatHandlerPending(sessionId) || listOpsForSession(sessionId).some(drainsQueue)) return startNextWhenFree(sessionId);
    // Asked before the message leaves the queue: with no way to start a turn it
    // is the only place the text still exists.
    if (hasInjects(sessionId) && !messageStarter?.canStart()) {
      logger.warn(`message(s) left queued sess=${sessionId}: nothing here can start a turn with them`);
      return;
    }
    const oldest = takeOldestWaiting(sessionId);
    if (!oldest) return;
    if ("turn" in oldest) oldest.turn.start();
    else messageStarter!.start(sessionId, oldest.message, joinLine(sessionId, { first: true }));
    if (isAnythingWaiting(sessionId)) startNextWhenFree(sessionId);
  } catch (e) {
    logger.warn(`could not start what waits sess=${sessionId}: ${(e as Error).message}`);
  }
}
