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
 *     before the turn starts, no word of the message is read as a slash
 *     command (`slashCommands: false`: whatever a caller's check missed, the
 *     turn itself never expands one), and the caller is sent only the reply's
 *     text, with a paragraph break where tools ran between its parts, that a
 *     step is waiting on the owner, an error, and exactly one `done`. Nothing
 *     else of the turn (tool calls, arguments, results) leaves. It answers how
 *     the turn ended (CallerTurnFailure): an error the turn recovered from (a
 *     provider retry) is not a failure, and a stop, which sends no error, is
 *     one, so whether it failed is read from the op's final state, as
 *     canonical-run.ts reads it for the chat.
 *   - fenceCallerText: text the caller wrote that goes into what the agent is
 *     told (bridgeContext) sits inside a fence it cannot close.
 *   - isCallerThreadName: a thread a caller names is a short lowercase name,
 *     which fits inside a session id and can name no other session.
 */

import { RateLimiter } from "../app-runtime/rate-limiter.js";
import { recordExternalIngestion } from "../data-lineage/external.js";
import { runChatTurn, type RunChatTurnArgs } from "../routes/chat/run-chat-turn.js";
import { CANARY_TRIP_MESSAGE, mirroredErrorText } from "../routes/chat/run-chat-turn/event-wiring.js";
import { ReplyText } from "../routes/chat/run-chat-turn/reply-text.js";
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

/** How a caller's turn failed: the op failed (`provider`: the model's run
 *  could not finish), it was stopped (`stopped`), the injection canary
 *  stopped it (`security`), it ended before any op ran (`not_started`: a
 *  sign-in, the turn lock or preparing the request), or the runner threw
 *  (`internal`). `message` is the raw error, for this machine's log. */
export interface CallerTurnFailure {
  kind: "provider" | "stopped" | "security" | "not_started" | "internal";
  message: string;
}

/** What an adapter hooks into a caller's turn. */
export interface CallerTurnHooks {
  /** Runs once the session is marked, inside the turn's error handling. */
  started?: () => void;
  /** Runs on every event of the turn, tool boundaries included, before it is
   *  sent; one (the turn's provider) comes right after the turn takes its
   *  session's slot (orchestrator.ts announceProvider). */
  everyEvent?: () => void;
  /** Runs once the turn has its op, with the op's id; for a turn that hands
   *  the message to a background worker in place of answering it, with the
   *  worker's, before that op is queued (RunChatTurnArgs.handedOff). */
  opStarted?: (opId: string) => void;
}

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

const THREAD_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A thread name a caller may give: 1-32 of a-z, 0-9, `_` and `-`, starting
 *  with a letter or digit. */
export function isCallerThreadName(thread: string): boolean {
  return THREAD_NAME.test(thread);
}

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
  if (event.type === "error") return { type: "error", message: event.othersMessage ?? event.message };
  return null;
}

/** The turn's events as the caller is sent them. The reply is assembled as
 *  every surface assembles it (ReplyText): text from before and after a tool
 *  round is sent with a paragraph break between, never run together. A
 *  replace is the chat's repair of its delivered text, which holds the error
 *  lines the chat shows: those are taken out, so no raw error reaches the
 *  caller inside a reply. */
function textOnlySink(send: (event: CallerTurnEvent) => void): (event: ServerEvent) => void {
  const reply = new ReplyText();
  const errorLines = new Set<string>();
  /** Send what the reply gained since `before`, as one delta. */
  const sendGrowth = (before: number) => {
    if (reply.value.length > before) send({ type: "delta", text: reply.value.slice(before) });
  };
  return (event) => {
    if (event.type === "tool_start" || event.type === "tool_end") {
      reply.toolBoundary();
      // The closing answer of a turn that ended with wrap_up rides its recap,
      // not the stream; a caller that read only the stream got nothing.
      const closing = closingAnswerOf(event);
      if (closing) {
        const before = reply.value.length;
        reply.closingRecap(closing);
        sendGrowth(before);
      }
      return;
    }
    // The chat's repair holds the owner's words for the error, not the caller's.
    if (event.type === "error") errorLines.add(mirroredErrorText(event.message));
    const out = toCallerEvent(event);
    if (!out) return;
    if (out.type === "delta") {
      const before = reply.value.length;
      reply.append(out.text);
      sendGrowth(before);
      return;
    }
    if (out.type === "replace") {
      const text = [...errorLines].reduce((t, line) => t.split(line).join(""), out.text);
      reply.set(text);
      send({ type: "replace", text });
      return;
    }
    send(out);
  };
}

/** What the turn's events said about how it ended. */
interface TurnEnding { opId: string; lastError: string | null; canaryTripped: boolean }

function noteEnding(ending: TurnEnding, event: ServerEvent): void {
  if (event.type === "chat_op_started" && typeof event.opId === "string") ending.opId = event.opId;
  if (event.type !== "error") return;
  ending.lastError = event.message;
  if (event.message === CANARY_TRIP_MESSAGE) ending.canaryTripped = true;
}

/** What this machine's log says of a stopped turn that sent no error: a
 *  stop (the owner's, or the caller's revocation) ends a turn without one. */
const STOPPED_WITHOUT_ERROR = "the turn was stopped on this machine";

/** How the turn ended, once runChatTurn has returned, read from the op's
 *  final state whenever the turn had an op, as canonical-run.ts opEndedFailed
 *  reads it: an error event alone is no failure (the recovery modules emit
 *  errors the op goes on from), and no error event is no success either (a
 *  stop sends none, and what streamed before it is no finished reply).
 *  Unread or unfinished, it is a failure: a reply is never sent on a guess. A
 *  turn with no op ended before one ran: failed when it sent an error. */
async function failureOf(ending: TurnEnding): Promise<CallerTurnFailure | null> {
  const message = ending.lastError;
  if (ending.canaryTripped) return { kind: "security", message: message ?? CANARY_TRIP_MESSAGE };
  if (!ending.opId) return message === null ? null : { kind: "not_started", message };
  let state: string | undefined;
  try {
    const { readOp } = await import("../ops/op-store.js");
    state = readOp(ending.opId)?.canonical?.state;
  } catch { state = undefined; }
  if (state === "succeeded") return null;
  if (state === "cancelled" || state === "cancelling") return { kind: "stopped", message: message ?? STOPPED_WITHOUT_ERROR };
  return { kind: state === "failed" ? "provider" : "internal", message: message ?? `the turn's op ended ${state ?? "unread"}` };
}

/**
 * Run one caller turn through the one chat-turn runner and send the caller
 * its events, ending with exactly one `done`, also when the turn throws. The
 * session is marked as holding outside content first; `started` then runs,
 * inside the same error handling. The caller has already claimed the turn.
 * The message is never read as a slash command; an adapter cannot ask otherwise.
 * Answers how the turn failed, or null when it finished.
 */
export async function runCallerTurn(
  turn: Omit<RunChatTurnArgs, "sseSink" | "slashCommands" | "handedOff">,
  send: (event: CallerTurnEvent) => void,
  hooks: CallerTurnHooks = {},
): Promise<CallerTurnFailure | null> {
  const ending: TurnEnding = { opId: "", lastError: null, canaryTripped: false };
  const sink = textOnlySink(send);
  let failure: CallerTurnFailure | null = null;
  try {
    recordExternalIngestion(turn.sessionId);
    hooks.started?.();
    await runChatTurn({
      ...turn,
      slashCommands: false,
      handedOff: (opId) => hooks.opStarted?.(opId),
      sseSink: (event) => {
        hooks.everyEvent?.();
        noteEnding(ending, event);
        if (event.type === "chat_op_started" && typeof event.opId === "string") hooks.opStarted?.(event.opId);
        sink(event);
      },
    });
    failure = await failureOf(ending);
  } catch (e) {
    failure = { kind: "internal", message: (e as Error).message };
    send({ type: "error", message: failure.message });
  } finally {
    send({ type: "done" });
  }
  return failure;
}
