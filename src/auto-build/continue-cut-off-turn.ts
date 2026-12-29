/**
 * An autonomous build's chat picks itself back up when a turn dies on an error.
 *
 * The owner chose autonomous mode to walk away, so a build must never wait on
 * them. But a turn that ended on an error just stopped: the habit tracker's
 * chat sat for hours with its plan at "Finish gates" after a provider 400
 * (2026-12-16), until the owner came back and typed "continue". The model-call
 * retries (resilience-policy.ts) never help there: they resend the same
 * request, and an error that is not transient fails the same way again.
 *
 * So once an errored turn is saved, the app sends the chat a message of its
 * own (chat-ws/app-message.ts), which starts a fresh turn from the saved
 * history, only when every one of these holds:
 *   - the chat's build is in autonomous mode, as start_app_build or
 *     run_build_plan recorded it (workflow-state.ts);
 *   - the chat's own plan still has open steps (the work is unfinished);
 *   - the error is not one only the owner can fix: sign-in, billing, a model
 *     that does not exist, a content refusal;
 *   - the chain is short: at most AUTO_CONTINUES_PER_FAILURE turns in a row,
 *     and never again after the same error, so a failure that repeats stops
 *     with the chat saying where it stopped (public/js/chat-progress.js).
 * A stop (the person's, or a limit's) is never continued: only errors reach
 * here. A rate limit is waited out before the message goes (app-message.ts).
 *
 * The chain is held in memory: a restart forgets it, which at most allows
 * one more short chain. Any turn that starts before the message goes, a
 * "continue" the owner typed included, cancels it.
 */
import type { TurnError } from "../providers/sanitize.js";
import { classify, type ErrorCategory } from "../resilience-policy.js";
import { readAppBuildWorkflow, type AppBuildMode } from "./workflow-state.js";
import { getOpenTasksForSession } from "../tools/task-tools.js";
import { isUserChat, sendAppMessageWhenIdle } from "../chat-ws/app-message.js";
import { noteIsNotTheirYes } from "../harness-text.js";
import { createLogger } from "../logger.js";

const logger = createLogger("auto-build.continue-cut-off-turn");

/** How many turns in a row the app starts after errors before it leaves the
 *  chat stopped for the owner. */
export const AUTO_CONTINUES_PER_FAILURE = 2;

/** Errors a new turn cannot get past: the owner has to act first. */
const OWNER_MUST_ACT: ReadonlySet<ErrorCategory> = new Set(["auth", "billing", "modelNotFound", "contentFilter"]);

/** One auto-continue: its place in the chain, and the error it answered. */
export interface Continued { attempt: number; errorKey: string }

export interface CutOffFacts {
  mode: AppBuildMode | undefined;
  openSteps: readonly string[];
  error: TurnError;
  /** The auto-continue whose turn just died, when it was one. */
  previous: Continued | undefined;
}

/** The same failure, whatever ids and offsets it carried this time (a
 *  request id, the column of a bad byte in a history that grew). */
function errorKeyOf(error: TurnError): string {
  return `${error.code} ${error.message}`
    .replace(/req_[A-Za-z0-9]+/g, "req")
    .replace(/[A-Za-z0-9_-]{24,}/g, "id")
    .replace(/\d{4,}/g, "n")
    .replace(/\s+/g, " ").trim().toLowerCase().slice(0, 200);
}

/** Whether the app continues this cut-off turn, and as which attempt. */
export function cutOffContinue(facts: CutOffFacts): Continued | null {
  if (facts.mode !== "autonomous" || facts.openSteps.length === 0) return null;
  if (OWNER_MUST_ACT.has(classify(new Error(facts.error.message)))) return null;
  const errorKey = errorKeyOf(facts.error);
  const previous = facts.previous;
  if (previous && (previous.errorKey === errorKey || previous.attempt >= AUTO_CONTINUES_PER_FAILURE)) return null;
  return { attempt: (previous?.attempt ?? 0) + 1, errorKey };
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** The message the chat receives: what failed, what is still open, and the
 *  care a resumed turn owes the work the dead one already did. */
export function cutOffContinueMessage(error: TurnError, openSteps: readonly string[], attempt: number): string {
  return [
    `(Sent by the app, not typed by the user: your last turn ended on an error. Continuing on its own, ${attempt} of ${AUTO_CONTINUES_PER_FAILURE}.)`,
    `The error: ${oneLine(`${error.code}: ${error.message}`, 300)}`,
    "This build is autonomous: the owner is not watching, so pick up where the last turn stopped. Your plan still has these steps open:",
    ...openSteps.map((s, i) => `  ${i + 1}. ${oneLine(s, 100)}`),
    "Check what the last turn already did before you redo anything, and do not repeat an action that already took effect. " +
      `${noteIsNotTheirYes("carry-on")} If the same error comes back, tell the owner what failed and where you stopped.`,
  ].join("\n");
}

const armed = new Map<string, symbol>();
const running = new Map<string, Continued>();

/** A turn is starting in `sessionId`: a continue not yet sent is no longer
 *  needed (the owner typed, or another message took the turn). */
export function noteChatTurnStarted(sessionId: string): void {
  armed.delete(sessionId);
}

function openStepsOf(sessionId: string): string[] {
  return getOpenTasksForSession(sessionId).map((t) => t.description);
}

/** A turn in `sessionId` just ended on `error` and was saved: continue it
 *  when the build's mode and the facts above say to. */
export function continueCutOffBuildTurn(sessionId: string, error: TurnError): void {
  if (!isUserChat(sessionId)) return;
  const next = cutOffContinue({
    mode: readAppBuildWorkflow(sessionId)?.mode,
    openSteps: openStepsOf(sessionId),
    error,
    previous: running.get(sessionId),
  });
  if (!next) return;
  const token = Symbol(sessionId);
  armed.set(sessionId, token);
  const sent = sendAppMessageWhenIdle(sessionId, () => {
    if (armed.get(sessionId) !== token) return null;
    armed.delete(sessionId);
    const steps = openStepsOf(sessionId);
    if (steps.length === 0) return null;
    running.set(sessionId, next);
    logger.info(`continuing ${sessionId} after an error (${next.attempt} of ${AUTO_CONTINUES_PER_FAILURE})`);
    return cutOffContinueMessage(error, steps, next.attempt);
  }, () => { if (running.get(sessionId) === next) running.delete(sessionId); });
  if (!sent) armed.delete(sessionId);
}

/** Test seam. */
export function _resetCutOffContinueForTest(): void {
  armed.clear();
  running.clear();
}
