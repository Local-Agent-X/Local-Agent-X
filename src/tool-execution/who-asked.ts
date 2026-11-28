/**
 * Who asked for the work a tool call belongs to: the first of the two
 * questions docs/proposals/security-modes.md decides by (the second is what
 * the action reaches).
 *
 *   you-clean         the owner started this chat turn, and the chat has read
 *                     nothing from outside
 *   you-read-outside  the owner started it, and the chat has read outside
 *                     content (a web page, an email, a fetched file) that is
 *                     still in front of the model and could have asked
 *   someone-else      another person's message started the turn
 *   no-one            a scheduled job, a background worker or an API dispatch:
 *                     nobody typed this into a chat
 *   unrecorded        a chat call outside any turn on record
 *
 * "Outside content read" is the chat's, for as long as the chat lives
 * (data-lineage/external.ts): text read three messages ago can still steer
 * the model.
 */
import type { CallContext, ToolCallContext } from "./context.js";
import { externalSourcesOf, hasExternalIngestion } from "../data-lineage/external.js";
import { turnStarterOf } from "../session/turn-starter.js";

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
  return hasExternalIngestion(sessionId)
    ? { kind: "you-read-outside", sources: externalSourcesOf(sessionId) }
    : { kind: "you-clean" };
}
