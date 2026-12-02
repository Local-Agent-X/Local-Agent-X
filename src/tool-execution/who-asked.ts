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
 *   someone-else      another person's message started the turn, or the work
 *                     a background task or job belongs to (a worker or
 *                     sub-agent such a turn submitted, at any depth)
 *   no-one            a scheduled job, a background worker or an API dispatch
 *                     of the owner's or the app's: nobody typed this into a chat
 *   unrecorded        a chat call outside any turn on record, or a call of
 *                     a background task or job whose lineage could not be
 *                     read to its end, or a call with no op id on a thread
 *                     another Agent X or an app writes into, with no turn
 *                     on record (never taken for the owner's work)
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
import { LINEAGE_UNREADABLE, rootStarterOf } from "../ops/op-starter.js";
import { holdsCallerWrittenText } from "../memory/synthetic-sessions.js";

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

/** A call with no chat turn of its own (a background task, a scheduled job,
 *  an API run) is someone else's when someone else started the work it
 *  belongs to: its op's stamp or the first one up its spawn lineage
 *  (ops/op-starter.ts), however long ago their turn ended. A worker or
 *  sub-agent that a peer's turn submitted is the peer's, never no-one's; one
 *  whose lineage could not be read is unrecorded, so a gate asks.
 *
 *  A call with no op id of its own is read against its session's running
 *  turn too: a turn's tool calls on the Claude CLI lane come back through
 *  /api/mcp/call as API dispatches, and a turn someone else started stays
 *  theirs there. The session id that route takes from its body can only make
 *  a call someone else's or unrecorded here, never the owner's, so it is
 *  safe to read. A thread another Agent X or an app writes into
 *  (holdsCallerWrittenText) with no turn on record is unrecorded, so a gate
 *  asks: such a call is most likely one of the caller's turn that came back
 *  after the turn released its slot. */
export function whoAsked(ctx: Pick<ToolCallContext, "callContext" | "sessionId" | "operationId">): WhoAsked {
  if (ctx.callContext !== "local") {
    const root = rootStarterOf(ctx.operationId);
    if (root === LINEAGE_UNREADABLE) return { kind: "unrecorded" };
    if (root) return { kind: "someone-else", by: root.by };
    if (ctx.operationId) return { kind: "no-one", run: RUNS[ctx.callContext] };
    const turn = turnStarterOf(ctx.sessionId);
    if (turn?.who === "other") return { kind: "someone-else", by: turn.by };
    // A thread a caller writes into, with no turn on record: most likely a
    // call of the caller's turn that came back after the turn ended.
    if (!turn && holdsCallerWrittenText(ctx.sessionId ?? "")) return { kind: "unrecorded" };
    return { kind: "no-one", run: RUNS[ctx.callContext] };
  }
  const starter = turnStarterOf(ctx.sessionId);
  if (!starter) return { kind: "unrecorded" };
  if (starter.who === "other") return { kind: "someone-else", by: starter.by };
  const sessionId = ctx.sessionId || "default";
  const sources = externalReadsSince(sessionId, ownerLastSpokeAt(sessionId));
  return sources ? { kind: "you-read-outside", sources } : { kind: "you-clean" };
}

/**
 * The peer this machine serves (another Agent X, or an app on this computer
 * the owner approved) that asked for the work a card is raised or a call is
 * parked for, as the card and the inbox item name it: "Agent X on Office PC".
 * Read from the op's stamp, or the first one up its spawn lineage, so a worker
 * or sub-agent a peer's turn started is named too; else from the session's
 * running turn (a call with no op of its own). The label is the app's words
 * and the name the owner confirmed (mcp-serve/peer-session.ts peerLabel),
 * never the peer's text. Null for the owner's work and for anyone else's:
 * a bridge contact's starter carries a name the contact chose, which no
 * card shows.
 */
export function peerAsker(ref: { sessionId?: string; operationId?: string }): string | null {
  const root = rootStarterOf(ref.operationId);
  if (root && root !== LINEAGE_UNREADABLE) return root.peerId ? root.by : null;
  const turn = turnStarterOf(ref.sessionId);
  return turn?.who === "other" && turn.peerId ? turn.by : null;
}
