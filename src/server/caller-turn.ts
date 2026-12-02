/**
 * The pieces shared by every adapter that runs a chat turn for a caller other
 * than the owner at the keyboard: an app's page (app-chat-turn.ts), and in the
 * same way any other caller the owner approved. Each adapter keeps what makes
 * it different: its session ids, its limits and their wording, who it says
 * started the turn, and what it tells the agent. What it takes from here keeps
 * a caller from being more than a caller asking:
 *
 *   - isOwnerOnlyCommand: a slash command is the owner's to type. `/approve`
 *     grants consent to a blocked step; other commands load a skill's method
 *     into the turn.
 *   - callerTurnClaims: a turn is claimed within the caller's rate, within a
 *     cap on its threads running at once (and, when set, on all its callers'
 *     together), and only on an idle thread. A busy thread is refused, not
 *     replaced: a new turn on a session answers its waiting approval cards
 *     "no" and can abort the running turn, which a caller must not be able to
 *     do by sending again.
 *   - runCallerTurn: the session counts as having taken in outside content
 *     before the turn starts, and the caller is sent only the reply's text,
 *     that a step is waiting on the owner, an error, and exactly one `done`.
 *     Nothing else of the turn (tool calls, arguments, results) leaves.
 *   - fenceCallerText: text the caller wrote that goes into what the agent is
 *     told (bridgeContext) sits inside a fence it cannot close.
 */

import { RateLimiter } from "../app-runtime/rate-limiter.js";
import { recordExternalIngestion } from "../data-lineage/external.js";
import { runChatTurn, type RunChatTurnArgs } from "../routes/chat/run-chat-turn.js";
import { hasActiveTurn } from "../session/turn-lock.js";
import { expandSlashCommand } from "../slash-commands.js";
import type { ServerEvent } from "../types.js";
import { closingAnswerOf } from "../tools/wrap-up.js";

/** Why a caller's request was refused, as the caller receives it. */
export interface CallerRefusal { status: number; code: string; error: string }

/** What a caller is sent while its turn runs. */
export type CallerTurnEvent =
  | { type: "delta"; text: string }
  | { type: "replace"; text: string }
  | { type: "needs_approval" }
  | { type: "error"; message: string }
  | { type: "done" };

/** True for a message only the owner may send: a slash command, `/approve` included. */
export function isOwnerOnlyCommand(message: string): boolean {
  return /^\s*\/approve\b/i.test(message) || expandSlashCommand(message) !== null;
}

export interface CallerTurnLimits {
  turnsPerMinute: number;
  /** Threads one caller may have answering at once. */
  runningThreads: number;
  /** Threads all callers of this kind may have answering at once; no cap when absent. */
  runningTotal?: number;
}

/** The refusals' wording, in the caller's own terms. */
export interface CallerTurnWording {
  rateLimited: string;
  tooManyThreads: string;
  /** Used when runningTotal is set. */
  tooManyInTotal?: string;
}

/** Take a caller's turn on a session. The returned function gives the turn
 *  back; call it exactly once, when the turn has ended. */
export type ClaimCallerTurn = (callerId: string, sessionId: string) => (() => void) | CallerRefusal;

const BUSY = "This thread is still answering. Wait for it to finish, or stop it.";

/** One kind of caller's turn claims, each with their own rate and caps. */
export function callerTurnClaims(limits: CallerTurnLimits, wording: CallerTurnWording): ClaimCallerTurn {
  const rate = new RateLimiter(limits.turnsPerMinute, 60_000);
  /** caller id → the sessions with a turn this claimer gave out and has not had back. */
  const running = new Map<string, Set<string>>();
  const runningTotal = () => [...running.values()].reduce((sum, sessions) => sum + sessions.size, 0);
  return (callerId, sessionId) => {
    if (!rate.check(callerId)) return { status: 429, code: "rate_limited", error: wording.rateLimited };
    const mine = running.get(callerId) ?? new Set<string>();
    if (mine.has(sessionId) || hasActiveTurn(sessionId)) return { status: 409, code: "busy", error: BUSY };
    if (mine.size >= limits.runningThreads) return { status: 429, code: "too_many_threads", error: wording.tooManyThreads };
    if (limits.runningTotal !== undefined && runningTotal() >= limits.runningTotal) {
      return { status: 429, code: "too_many_in_total", error: wording.tooManyInTotal ?? wording.tooManyThreads };
    }
    mine.add(sessionId);
    running.set(callerId, mine);
    return () => {
      mine.delete(sessionId);
      if (mine.size === 0) running.delete(callerId);
    };
  };
}

/** Caller-written text for the agent's context, fenced as `<<<label … >>>`.
 *  The text cannot close the fence: a `>>>` inside it is broken up. */
export function fenceCallerText(label: string, text: string): string[] {
  return [`<<<${label}`, text.replace(/>>>/g, "> > >"), ">>>"];
}

function toCallerEvent(event: ServerEvent): CallerTurnEvent | null {
  if (event.type === "stream" && "replace" in event && event.replace === true) return { type: "replace", text: event.text };
  if (event.type === "stream" && "delta" in event && typeof event.delta === "string") return { type: "delta", text: event.delta };
  if (event.type === "approval_requested") return { type: "needs_approval" };
  if (event.type === "error") return { type: "error", message: event.message };
  return null;
}

function textOnlySink(send: (event: CallerTurnEvent) => void): (event: ServerEvent) => void {
  let sentText = false;
  return (event) => {
    // The closing answer of a turn that ended with wrap_up rides its recap,
    // not the stream; a caller that read only the stream got nothing.
    const closing = closingAnswerOf(event);
    if (closing) {
      send({ type: "delta", text: sentText ? `\n\n${closing}` : closing });
      sentText = true;
      return;
    }
    const out = toCallerEvent(event);
    if (!out) return;
    if ((out.type === "delta" || out.type === "replace") && out.text.length > 0) sentText = true;
    send(out);
  };
}

/**
 * Run one caller turn through the one chat-turn runner and send the caller
 * its events, ending with exactly one `done`, also when the turn throws. The
 * session is marked as holding outside content first; `started` then runs,
 * inside the same error handling. The caller has already claimed the turn.
 */
export async function runCallerTurn(
  turn: Omit<RunChatTurnArgs, "sseSink">,
  send: (event: CallerTurnEvent) => void,
  started?: () => void,
): Promise<void> {
  try {
    recordExternalIngestion(turn.sessionId);
    started?.();
    await runChatTurn({ ...turn, sseSink: textOnlySink(send) });
  } catch (e) {
    send({ type: "error", message: (e as Error).message });
  } finally {
    send({ type: "done" });
  }
}
