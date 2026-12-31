/**
 * What a chat's prompt head was built with, kept on disk.
 *
 * Several parts of the system text are held for a chat so its cached prefix
 * does not move between messages: the frozen sections
 * (session-prompt-snapshot.ts), the deferred-tool manifest
 * (tools/deferred-manifest-pin.ts) and the memory context
 * (canonical-loop/chat-runner/local-memory-pin.ts). Each kept its copy in the
 * server's memory only, so every restart built all of them again from the
 * current state, the head came out different, and the chat's next message
 * read the whole prompt again. On a local model with a 630k window that was
 * 283k tokens and two minutes, after each of the day's restarts and updates
 * (chat-my7lf1ar, 2026-12-28 to 12-31). The session's tool list was moved to
 * disk for the same reason (agent-request/prepare-request/session-tool-memory.ts).
 *
 * One file per chat holds every pin its holders set, each under a key of its
 * own. A file older than PINS_KEPT_MS is not read back: the app map has no
 * channel that reports what changed since it was frozen, so a chat that
 * outlives its pins by that long gets a current head at its next restart, one
 * re-read. Leaf module: it is imported from tools/ and canonical-loop/.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { atomicWriteFileSync } from "../util/json-store.js";

const logger = createLogger("context.session-prompt-pins");

const DIR = "session-prompt-pins";
const MAX_SESSIONS_IN_MEMORY = 500;
/** How long a chat's saved pins are read back after a restart. */
export const PINS_KEPT_MS = 7 * 24 * 60 * 60_000;

interface Saved {
  /** When the chat's first pin was set. */
  madeAt: number;
  pins: Record<string, unknown>;
}

const sessions = new Map<string, Saved>();

/** A session id that is safe as a file name; anything else is kept in memory only. */
const SAFE_ID = /^[\w.-]{1,200}$/;

function fileOf(sessionId: string): string | null {
  return SAFE_ID.test(sessionId) ? join(getLaxDir(), DIR, `${sessionId}.json`) : null;
}

function readSaved(sessionId: string, now: number): Saved | undefined {
  const file = fileOf(sessionId);
  if (!file || !existsSync(file)) return undefined;
  try {
    const saved = JSON.parse(readFileSync(file, "utf-8")) as Partial<Saved> | null;
    if (!saved || typeof saved.madeAt !== "number" || !saved.pins || typeof saved.pins !== "object") return undefined;
    if (now - saved.madeAt > PINS_KEPT_MS) return undefined;
    return { madeAt: saved.madeAt, pins: { ...saved.pins } };
  } catch (e) {
    logger.warn(`unreadable ${file}: ${(e as Error).message}`);
    return undefined;
  }
}

function load(sessionId: string, now: number): Saved | undefined {
  const known = sessions.get(sessionId);
  if (known) return known;
  const saved = readSaved(sessionId, now);
  if (saved) keep(sessionId, saved);
  return saved;
}

function keep(sessionId: string, saved: Saved): void {
  if (!sessions.has(sessionId) && sessions.size >= MAX_SESSIONS_IN_MEMORY) {
    sessions.delete(sessions.keys().next().value as string);
  }
  sessions.set(sessionId, saved);
}

/** The pin a holder set for this chat under `key`, in this process or before a restart. */
export function sessionPromptPin<T>(sessionId: string, key: string, now: number = Date.now()): T | undefined {
  return load(sessionId, now)?.pins[key] as T | undefined;
}

/** Set a chat's pin. `value` is saved as JSON, so it holds no Set, Map or Date. */
export function pinForSessionPrompt(sessionId: string, key: string, value: unknown, now: number = Date.now()): void {
  let saved = load(sessionId, now);
  if (!saved) { saved = { madeAt: now, pins: {} }; keep(sessionId, saved); }
  saved.pins[key] = value;
  const file = fileOf(sessionId);
  if (!file) return;
  try {
    mkdirSync(join(getLaxDir(), DIR), { recursive: true });
    atomicWriteFileSync(file, JSON.stringify(saved));
  } catch (e) {
    // The pin still holds for this process; only the next restart re-reads.
    logger.warn(`could not save ${file}: ${(e as Error).message}`);
  }
}

/** The chat is erased, or starts over: nothing it pinned is kept. */
export function forgetSessionPromptPins(sessionId: string): void {
  sessions.delete(sessionId);
  const file = fileOf(sessionId);
  if (file) rmSync(file, { force: true });
}

/** What a restart leaves: the saved files, without this process's copies. */
export function _dropSessionPromptPinsFromMemoryForTests(): void {
  sessions.clear();
}

/** Forget every chat's pins, saved copies included (tests run on a temp data dir). */
export function _resetSessionPromptPinsForTests(): void {
  sessions.clear();
  rmSync(join(getLaxDir(), DIR), { recursive: true, force: true });
}
