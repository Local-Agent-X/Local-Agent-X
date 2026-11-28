/**
 * Who asked for the work a tool call belongs to: the first of the two
 * questions docs/proposals/security-modes.md decides by (the second is what
 * the action reaches).
 *
 *   you-clean         the turn is the owner's (a message they sent, or the app
 *                     posting into their chat), and the chat has read nothing
 *                     from outside since the owner's last message
 *   you-read-outside  the turn is the owner's, and since their last message
 *                     the chat has read outside content (a web page, an
 *                     email, a fetched file) that could have asked
 *   someone-else      another person's message started the turn
 *   no-one            a scheduled job, a background worker or an API dispatch:
 *                     nobody typed this into a chat
 *   unrecorded        a chat call outside any turn on record
 *
 * "Since the owner's last message" is the owner's ruling (2026-11-28) over
 * the proposal's "for the rest of the chat": a new message from the owner is
 * them asking again. Only a message the owner sent moves it. A turn the app
 * started (a background task ended, a build decision) does not, so what was
 * read before it still counts.
 */
import type { CallContext, ToolCallContext } from "./context.js";
import { externalReadsSince } from "../data-lineage/external.js";
import { ownerLastSpokeAt, turnStarterOf } from "../session/turn-starter.js";

export type WhoAsked =
  | { kind: "you-clean" }
  | { kind: "you-read-outside"; sources: string[] }
  | { kind: "someone-else"; by: string }
  | { kind: "no-one"; run: string }
  | { kind: "unrecorded" };

const RUNS: Record<Exclude<CallContext, "local">, string> = {
  cron: "a scheduled job",
  delegated: "a background task",
  api: "an API run",
};

export function whoAsked(ctx: Pick<ToolCallContext, "callContext" | "sessionId">): WhoAsked {
  if (ctx.callContext !== "local") return { kind: "no-one", run: RUNS[ctx.callContext] };
  const starter = turnStarterOf(ctx.sessionId);
  if (!starter) return { kind: "unrecorded" };
  if (starter.who === "other") return { kind: "someone-else", by: starter.by };
  const sessionId = ctx.sessionId || "default";
  const sources = externalReadsSince(sessionId, ownerLastSpokeAt(sessionId));
  return sources ? { kind: "you-read-outside", sources } : { kind: "you-clean" };
}
