/**
 * A chat that goes on from another: a fork, a handoff to code mode, a summary
 * in a new chat. It opens on the first one's words, so what the app knows about
 * those words, and the limits the first chat was under, hold in it too. Without
 * this a page, an email or a secret read in the first chat was read by nobody
 * in the second, and a limited chat was free once forked.
 *
 * What passes, and how, is session/passed-on-protections.ts, kind "goes on".
 * Beside that list: a handoff's brief changed on disk since a sensitive read
 * began is marked by its own text (routes/sessions-fork.ts).
 */
import { passOnLimits, passOnReads, type ChatOpening } from "./passed-on-protections.js";

/** Call it before the new chat holds any of the first one's words. */
export function chatGoesOnFrom(firstId: string, nextId: string, opening: ChatOpening): void {
  passOnLimits(firstId, nextId, "goes on", opening);
  passOnReads(firstId, nextId, "goes on");
}
