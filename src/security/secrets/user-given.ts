// A value the user typed in a chat is theirs to use there. A credential read
// from a project's dotenv file, or masked out of an output, is refused on a
// command line and in what is sent because it can only have got there by a leak;
// one the user wrote in their own message did not.
//
// One answer for every lane that asks: a shell command line, a request, an
// email, any other tool that sends, and the bytes at the moment they are sent.
// As typed, percent-encoded, or in base64 or hex, so `user:<password>` in a
// Basic header is honoured too. Not split up or respelled, and not beside
// another known secret in the same encoded text. It clears what it covers and
// nothing larger: a vault's value with the typed one inside it stays refused.
//
// Recorded at dispatch from what the owner typed (tool-execution/
// unnamed-delete-gate.ts ownerTyped), for that chat's turn only: another
// agent's message, a paste and a worker's task are not the owner typing. Never
// a value the vault or the app holds.

import { ENV_VALUE_MASK } from "./credential-patterns.js";
import { canClearSecret } from "./evidence.js";
import { knownEvidence, knownSecretsIn, knownSecretValues } from "./known-secrets.js";
import { peelEncodedRuns } from "./secret-decode-engine.js";
import { buildNormalizedView } from "./secret-normalize.js";
import { secretsWithEffect } from "./secret-scanner.js";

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
 *  known value, one that is not freed is looked for. */
const allViews = (text: string): string[] => [...plainViews(text), buildNormalizedView(text).normalized];

const mayBeFreed = (value: string): boolean => canClearSecret(knownEvidence(value), "user-typed");

/** Does `sent`, plain or encoded, carry one of `values` that nobody holds, and
 *  no other known secret? One that has a freed value inside it is another: it is
 *  looked for before anything is taken out. */
export function carriesOnly(sent: string, values: readonly string[]): boolean {
  const free = values.filter(mayBeFreed);
  if (free.length === 0) return false;
  return plainViews(sent).some((view) => free.some((value) => view.includes(value))) &&
    allViews(sent).every((view) => knownSecretsIn(view).every((value) => free.includes(value)));
}

/** Does `text` hold a known secret that has one of `cleared` inside it? Taking
 *  the cleared one out of the text would hide it. */
export function holdsLargerSecret(text: string, cleared: readonly string[]): boolean {
  const larger = knownSecretValues().filter((value) => !cleared.includes(value) && cleared.some((part) => part !== "" && value.includes(part)));
  return larger.length > 0 && allViews(text).some((view) => larger.some((value) => view.includes(value)));
}

/** Is the value a word of its own, and not a piece of a longer one? */
function standsAlone(text: string, value: string): boolean {
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
    const before = text.slice(Math.max(0, at - 3), at);
    if (/[\w-]$/.test(before) && !/%[0-9A-Fa-f]{2}$/.test(before)) return false;
    if (/^[\w-]/.test(text.slice(at + value.length))) return false;
  }
  return true;
}

/** Is a finding that stands on `sent` all about `values`? Not when one is only a
 *  piece of what was found, nor with a credential beside it in the same text. */
export function coversFinding(sent: string, values: readonly string[]): boolean {
  if (!carriesOnly(sent, values)) return false;
  const free = values.filter(mayBeFreed).toSorted((a, b) => b.length - a.length);
  const without = (view: string) => free.reduce((text, value) => text.split(value).join(ENV_VALUE_MASK), view);
  return free.every((value) => free.some((longer) => longer !== value && longer.includes(value)) || standsAlone(sent, value)) &&
    plainViews(sent).every((view) => { const rest = without(view); return rest === view || secretsWithEffect(rest, "outlive:user-typed").length === 0; });
}

/** Did the owner type the known value that stands in `sent`, in this chat? */
export function userGaveSecret(sessionId: string, sent: string): boolean {
  return carriesOnly(sent, given.get(sessionId) ?? []);
}

/** Did the owner type what a finding on `sent` is about, in this chat? For a
 *  scan that also finds shapes. */
export function userGaveFinding(sessionId: string, sent: string): boolean {
  return coversFinding(sent, given.get(sessionId) ?? []);
}
