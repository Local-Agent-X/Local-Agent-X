// A value the user typed in a chat is theirs to use there. A credential read
// from a project's dotenv file, or masked out of an output, is refused on a
// command line and in what is sent because it can only have got there by a leak;
// one the user wrote in their own message did not.
//
// One answer for every lane that asks: a shell command line, a request, an
// email, any other tool that sends, and the bytes at the moment they are sent.
// As typed, percent-encoded, or in base64 or hex, so `user:<password>` in a
// Basic header is honoured too. Not split up or respelled, and not beside
// another known secret in the same encoded text.
//
// Recorded at dispatch from what the owner typed (tool-execution/
// unnamed-delete-gate.ts ownerTyped), for that chat's turn only: another
// agent's message, a paste and a worker's task are not the owner typing. Never
// a value the vault or the app holds.

import { isHeldSecret, knownSecretsIn } from "./known-secrets.js";
import { peelEncodedRuns } from "./secret-decode-engine.js";

const MAX_SESSIONS = 256;
const given = new Map<string, readonly string[]>();

/** Note which known values stand in what the owner typed in this chat. */
export function recordUserGiven(sessionId: string, typed: string): void {
  if (!sessionId) return;
  const values = typed === "" ? [] : knownSecretsIn(typed);
  given.delete(sessionId);
  if (values.length === 0) return;
  given.set(sessionId, values);
  if (given.size > MAX_SESSIONS) given.delete(given.keys().next().value!);
}

/** Does `sent`, plain or encoded, carry one of `values` that nobody holds, and
 *  no other known secret? */
export function carriesOnly(sent: string, values: readonly string[]): boolean {
  const free = values.filter((v) => !isHeldSecret(v));
  if (free.length === 0) return false;
  let carries = false;
  for (const view of [sent, ...peelEncodedRuns(sent).flatMap((run) => run.views)]) {
    let rest = view;
    for (const value of free) rest = rest.split(value).join("\0");
    if (rest !== view) carries = true;
    if (knownSecretsIn(rest).length > 0) return false;
  }
  return carries;
}

/** Did the owner type what stands in `sent`, in this chat? */
export function userGaveSecret(sessionId: string, sent: string): boolean {
  return carriesOnly(sent, given.get(sessionId) ?? []);
}
