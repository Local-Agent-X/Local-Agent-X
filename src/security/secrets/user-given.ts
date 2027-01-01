// A value the user typed in a chat is theirs to use there. A credential read
// from a project's dotenv file, or masked out of an output, is refused on a
// command line and in what is sent because it can only have got there by a leak;
// one the user wrote in their own message did not.
//
// One answer for every lane that asks: a shell command line, a request, an
// email, any other tool that sends, and the bytes at the moment they are sent.
// As typed, percent-encoded, or in base64 or hex, so `user:<password>` in a
// Basic header is honoured too. Not split up or respelled, and not beside
// another known secret in the same encoded text. It does not clear a larger
// secret it is a piece of, one the vault, the app or a dotenv file holds.
//
// Recorded at dispatch from what the owner typed (tool-execution/
// unnamed-delete-gate.ts ownerTyped), for that chat's turn only: another
// agent's message, a paste and a worker's task are not the owner typing. Never
// a value the vault or the app holds.

import { canClearSecret, hasSecretEffect } from "./evidence.js";
import { heldSecretsIn, knownEvidence, knownSecretsIn, knownSecretValues, vaultNameOf } from "./known-secrets.js";
import { peelEncodedRuns } from "./secret-decode-engine.js";
import { buildNormalizedView } from "./secret-normalize.js";
import { addsNothingTo } from "./stored-setting.js";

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

/** `text` as written, and as each encoded run in it reads. */
const plainViews = (text: string): string[] => [text, ...peelEncodedRuns(text).flatMap((run) => run.views)];
/** Those, and `text` without what only disguises it: wherever the scan finds a
 *  known value. */
const allViews = (text: string): string[] => [...plainViews(text), buildNormalizedView(text).normalized];

/** Does `text` hold a larger secret with one of the `cleared` inside it? Taking
 *  the cleared one out would hide it, so it is looked for first. `unless`: one
 *  the user may send as it is. */
export function holdsLargerSecret(text: string, cleared: readonly string[], unless: (value: string) => boolean = () => false): boolean {
  const larger = knownSecretValues().filter((value) => {
    const parts = cleared.filter((part) => part !== "" && part !== value && value.includes(part));
    return parts.length > 0 && !cleared.includes(value) && hasSecretEffect(knownEvidence(value), "outlive:cleared-part") &&
      !parts.some((part) => addsNothingTo(part, value)) && !unless(value);
  });
  return larger.length > 0 && allViews(text).some((view) => larger.some((value) => view.includes(value)));
}

/** Does `sent`, plain or encoded, carry one of `values` that nobody holds, and
 *  no other known secret, nor a larger one it is a piece of? */
export function carriesOnly(sent: string, values: readonly string[]): boolean {
  const free = values.filter((value) => canClearSecret(knownEvidence(value), "user-typed"));
  if (free.length === 0) return false;
  let carries = false;
  for (const view of plainViews(sent)) {
    let rest = view;
    for (const value of free) rest = rest.split(value).join("\0");
    if (rest !== view) carries = true;
    if (knownSecretsIn(rest).length > 0) return false;
  }
  return carries && !holdsLargerSecret(sent, free);
}

/** The known values in `sent`, plain or encoded, that only an output masker's
 *  guess ever took for a secret. */
export function guessedSecretsIn(sent: string): string[] {
  return [...new Set(plainViews(sent).flatMap(knownSecretsIn))].filter((value) => hasSecretEffect(knownEvidence(value), "hold:known-guess"));
}

/** Did the owner type what stands in `sent`, in this chat? */
export function userGaveSecret(sessionId: string, sent: string): boolean {
  return carriesOnly(sent, given.get(sessionId) ?? []);
}

/** For a refusal: which of the vault's entries stand in `text`, so the one who
 *  reads it can send them by name. "" when none does. */
export function vaultEntriesNote(text: string): string {
  const names = new Set(allViews(text).flatMap((view) => heldSecretsIn(view)).flatMap(({ sources }) => sources.map(vaultNameOf)).filter((name) => name !== null));
  return names.size === 0 ? "" : ` It holds the vault's ${[...names].map((name) => `"${name}"`).join(", ")}.`;
}
