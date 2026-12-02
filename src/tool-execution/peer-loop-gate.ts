// A turn someone else started never asks another Agent X to do something.
//
// Another Agent X the owner paired, or an app on this computer they approved,
// asks this machine's agent for one chat turn (src/mcp-serve/). If that turn
// could call a peer's tools in turn, two machines that each added the other
// would ask each other without end, each turn spending its owner's model
// budget, and a request would reach a third machine none of whose owners
// asked for it. So a call to a peer's tool (mcp-client isPeerMcpTool: a
// server that answered as another Agent X) is refused outright, with nothing
// sent and no card, when who-asked (who-asked.ts) is someone else:
//
//   - a turn another Agent X or an approved app started over mcp-serve;
//   - a turn another person's message started on a messaging bridge, or the
//     agent's own request to its chat route: neither is the owner asking;
//   - a worker, sub-agent or job such a turn handed work to, at any depth and
//     after the turn ended (ops/op-starter.ts follows the root), so handing
//     the request to a sub-agent does not pass it on either.
//
// The rule is this machine's own: it needs nothing from the caller (no hop
// count or chain id it could leave out), and a third machine is never reached
// from a request that came from a second. The serve listener's rate and
// concurrency limits stay the backstop.
//
// A call with nobody on record may be someone else's, so it is never taken
// for the owner's work: the owner is asked on a card, as the request-to-its-
// own-server gate asks (own-server-change-gate.ts). That is a chat call
// outside any turn on record, a background call whose lineage could not be
// read to its end, and a call on a thread another Agent X or an app writes
// into that came back after its turn ended (who-asked.ts).
//
// A chat or voice turn of the owner's never takes words from such work
// (canonical-loop/control-api-messaged-by.ts), and such work reaches only its
// own ops by id (ops/tools/op-reach.ts): who-asked reads a chat turn by the
// person who started it, so words redirected into the owner's live turn would
// otherwise make its next request to another Agent X read as the owner's.
//
// It runs before the kernel and every gate that could raise a card or offer
// to clear a block: a call this rule refuses is never put to the owner as if
// they had asked for it.

import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { CONTINUE } from "./context.js";
import { isPeerMcpTool } from "../mcp-client/index.js";
import { addApprovalReason } from "./approval-card-text.js";
import { refuseChangeBySomeoneElse, type OwnerOnlyWords } from "./own-server-change-gate.js";
import { whoAsked } from "./who-asked.js";
import { createLogger } from "../logger.js";

const logger = createLogger("tool-execution.peer-loop");

const PASS_ON_WORDS: OwnerOnlyWords = {
  rule: "Only the owner sends a request from this machine to another Agent X",
  tell: "Tell them that this machine passes a request on to another Agent X only when its owner asks, answer what you can here yourself, and continue with the rest of their request.",
};

/** The card's reason for a request to another Agent X from work whose lineage could not be read. */
function unrecordedAskReason(toolName: string): string {
  return `The agent wants to send a request to another Agent X (${toolName}) outside a chat turn you started. Approve it only if you asked for this.`;
}

export function peerLoopGate(ctx: ToolCallContext): PhaseOutcome {
  if (!isPeerMcpTool(ctx.tc.name)) return CONTINUE;
  const who = whoAsked(ctx);
  if (who.kind === "unrecorded") {
    logger.info(`[who-asked] ${ctx.tc.name}: nobody on record, the owner is asked (session ${ctx.sessionId ?? "none"}, op ${ctx.operationId ?? "none"})`);
    addApprovalReason(ctx, unrecordedAskReason(ctx.tc.name));
    return CONTINUE;
  }
  if (who.kind !== "someone-else") return CONTINUE;
  logger.info(`[who-asked] ${ctx.tc.name} refused: a request to another Agent X in work someone else started (session ${ctx.sessionId ?? "none"}, op ${ctx.operationId ?? "none"})`);
  return refuseChangeBySomeoneElse(ctx, who.by, ctx.tc.name, PASS_ON_WORDS);
}
