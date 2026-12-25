// A value the user typed in a chat is theirs to use there. A credential read
// from a project's dotenv file, or masked out of an output, is refused on a
// command line and in a request because it can only have got there by a leak;
// one the user wrote in their own message did not. The same answer for both,
// and for the bytes at the moment they are sent.
//
// Recorded at dispatch from the messages a person wrote (tool-execution/
// unnamed-delete-gate.ts allHumanText: no harness row, no outside message), for
// that chat only. Never a value the vault or the app holds.

import { isHeldSecret, knownSecretsIn } from "./known-secrets.js";

const MAX_SESSIONS = 256;
const given = new Map<string, ReadonlySet<string>>();

/** Note which known values stand in what the user wrote in this chat. */
export function recordUserGiven(sessionId: string, userWords: string): void {
  if (!sessionId) return;
  const values = userWords === "" ? [] : knownSecretsIn(userWords).filter((v) => !isHeldSecret(v));
  given.delete(sessionId);
  if (values.length === 0) return;
  given.set(sessionId, new Set(values));
  if (given.size > MAX_SESSIONS) given.delete(given.keys().next().value!);
}

/** Did the user type this value in this chat, and does nobody hold it? */
export function userGaveSecret(sessionId: string, value: string): boolean {
  return given.get(sessionId)?.has(value) === true && !isHeldSecret(value);
}
