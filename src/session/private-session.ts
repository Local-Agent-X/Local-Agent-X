/**
 * A private chat: no model call made for it goes to a cloud AI provider,
 * ever. Its point is that the conversation is not sent to an AI company, so
 * the line is on model calls only: web search, http, the browser and the
 * other tools stay available (owner, 2026-12-14). There is no fallback: a
 * call that could only go to the cloud is refused with the reason, and the
 * work stops and says so. The machine-wide strict local-only setting
 * (local-only-policy.ts) is broader and separate.
 *
 * Which chat a model call serves is carried by an async scope, opened where a
 * chat's work runs, so the calls inside it (the turn, its classifiers,
 * compaction, a build's judgments) are checked without each one passing the
 * session down. The functions a chat's work goes through open it themselves
 * (the scheduler's op launch, tool calls, request preparation, the end of a
 * turn, the conversation summary, a voice call), so no route or job calling
 * one has to remember to; private-session-callers.test.ts lists them and every
 * file that makes a single model call. Every place that sends a model request
 * calls refuseCloudModelSend first (private-session-sends.test.ts holds the
 * list).
 *
 * A chat is marked by a file of its own under private-sessions/, so the mark
 * cannot be lost to a damaged shared record: once private, it stays private.
 * What the chat starts (a worker, a build) is marked too, so it stays private
 * after a restart.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { isLoopbackUrl } from "../local-only-policy.js";
import { isPinnableSessionId, sessionModelPins } from "./model-pin.js";

interface SessionScope {
  sessionId: string;
  isPrivate: boolean;
  /** The chat with a pinned model this one was opened inside (a run a chat started). */
  pinnedOutside: string | null;
}
const scope = new AsyncLocalStorage<SessionScope>();

function markerPath(sessionId: string): string {
  return join(getLaxDir(), "private-sessions", sessionId);
}

export function isPrivateSession(sessionId: string | undefined | null): boolean {
  return !!sessionId && isPinnableSessionId(sessionId) && existsSync(markerPath(sessionId));
}

/** Mark a chat (or a worker or build it started) private, for good. */
export function markSessionPrivate(sessionId: string): void {
  if (!isPinnableSessionId(sessionId)) throw new Error("invalid session id");
  mkdirSync(join(getLaxDir(), "private-sessions"), { recursive: true });
  writeFileSync(markerPath(sessionId), new Date().toISOString());
}

/** Every chat marked private. */
export function privateSessionIds(): string[] {
  const dir = join(getLaxDir(), "private-sessions");
  return existsSync(dir) ? readdirSync(dir).filter(isPinnableSessionId) : [];
}

/** A chat that starts from a private one's words (a fork, a summary carried
 *  into a new chat) is private too, on the model the first one ran on. */
export function keepCopyPrivate(fromId: string, toId: string): void {
  if (!isPrivateSession(fromId)) return;
  markSessionPrivate(toId);
  const pins = sessionModelPins();
  const pin = pins.get(fromId);
  if (pin) pins.set(toId, { provider: pin.provider, model: pin.model, ...(pin.effort ? { effort: pin.effort } : {}) });
}

/** Run `fn` as the work of `sessionId`; a private session's scope makes every
 *  model send inside it local-only. A scope already private stays private. */
export function runForSession<T>(sessionId: string | undefined, fn: () => T): T {
  if (!sessionId || privateSessionInScope()) return fn();
  return scope.run({ sessionId, isPrivate: isPrivateSession(sessionId), pinnedOutside: pinnedChatInScope() }, fn);
}

/** The chat whose own pinned model the current work follows: the session it serves, or the
 *  chat that started that one; null when neither has a pin (the settings provider applies). */
export function pinnedChatInScope(): string | null {
  const now = scope.getStore();
  if (!now) return null;
  return sessionModelPins().get(now.sessionId) ? now.sessionId : now.pinnedOutside;
}

/** The private chat the current work serves, or null. */
export function privateSessionInScope(): string | null {
  const now = scope.getStore();
  return now?.isPrivate ? now.sessionId : null;
}

/** Ollama's cloud models are served by ollama.com through the local daemon:
 *  a loopback address that still sends the conversation off the machine. */
function isOllamaCloudModel(model: string | undefined): boolean {
  return !!model && /(?:^|[-:])cloud$/i.test(model.trim());
}

export interface ModelSendTarget {
  provider: string;
  /** The endpoint the request goes to, when the caller knows it. */
  baseUrl?: string;
  model?: string;
}

/** Whether a model request to `target` leaves this machine. Only a local
 *  runtime on a loopback address serving a model of its own stays. */
export function isCloudModelTarget(target: ModelSendTarget): boolean {
  const local = target.provider === "local" || target.provider === "ollama" || target.provider === "custom";
  if (!local) return true;
  if (target.baseUrl && !isLoopbackUrl(target.baseUrl)) return true;
  return isOllamaCloudModel(target.model);
}

export class PrivateSessionRefusal extends Error {
  constructor(readonly where: string, target: ModelSendTarget) {
    super(`This chat is private, so nothing is sent to a cloud AI model. ${where} would have used ` +
      `${target.provider}${target.model ? ` (${target.model})` : ""}${target.baseUrl ? ` at ${target.baseUrl}` : ""}. ` +
      `Pick a model running on this machine.`);
    this.name = "PrivateSessionRefusal";
  }
}

/** Throw before a model request leaves the machine for a private chat. */
export function refuseCloudModelSend(where: string, target: ModelSendTarget): void {
  if (privateSessionInScope() && isCloudModelTarget(target)) throw new PrivateSessionRefusal(where, target);
}
