// The ids of messages answered with no row in the chat that names them: a
// `/approve`, a spoken yes, a quick command, the second copy of a queued one.
// Sent again they are not done again (received-messages.ts), after a restart
// too: a phone finds out what became of its message on its next link, and a
// restart is what most often ends one. Ids only. A private chat's stay in memory.

import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createLogger } from "../logger.js";
import { isPrivateSession } from "../session/private-session.js";
import { createJsonStore } from "../util/json-store.js";

const logger = createLogger("chat-ws.answered-messages");
const MAX_ANSWERED = 1_000;
/** A client that lost its link is told of the newest: it asks after what it sent last. */
const MAX_TOLD = 50;

/** `chat id`s, oldest first. */
const answeredIds = new Set<string>();
const saved = createJsonStore<{ answered: string[] }>(
  () => join(getLaxDir(), "answered-messages.json"),
  { defaults: () => ({ answered: [] }) },
);

const keyOf = (sessionId: string, id: string): string => `${sessionId} ${id}`;
const savedKeys = (): string[] => { const { answered } = saved.load(); return Array.isArray(answered) ? answered : []; };

export function noteAnswered(sessionId: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const keys = ids.map((id) => keyOf(sessionId, id));
  for (const key of keys) answeredIds.add(key);
  while (answeredIds.size > MAX_ANSWERED) answeredIds.delete(answeredIds.keys().next().value!);
  if (isPrivateSession(sessionId)) return;
  write((answered) => [...answered.filter((key) => !keys.includes(key)), ...keys].slice(-MAX_ANSWERED));
}

export function isAnswered(sessionId: string, ids: readonly string[]): boolean {
  if (ids.some((id) => answeredIds.has(keyOf(sessionId, id)))) return true;
  const onDisk = savedKeys();
  return ids.some((id) => onDisk.includes(keyOf(sessionId, id)));
}

/** The newest answered messages of a chat, oldest first. */
export function answeredIn(sessionId: string): string[] {
  const start = keyOf(sessionId, "");
  return [...new Set([...savedKeys(), ...answeredIds])].filter((key) => key.startsWith(start)).map((key) => key.slice(start.length)).slice(-MAX_TOLD);
}

/** The chat is erased. */
export function forgetAnswered(sessionId: string): void {
  const start = keyOf(sessionId, "");
  for (const key of [...answeredIds]) if (key.startsWith(start)) answeredIds.delete(key);
  if (savedKeys().some((key) => key.startsWith(start))) write((answered) => answered.filter((key) => !key.startsWith(start)));
}

function write(change: (answered: string[]) => string[]): void {
  try {
    saved.mutate((draft) => { draft.answered = change(Array.isArray(draft.answered) ? draft.answered : []); });
  } catch (e) {
    logger.warn(`not kept for after a restart: ${(e as Error).message}`);
  }
}
