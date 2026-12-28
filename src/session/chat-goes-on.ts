/**
 * A chat that goes on from another: a fork, a handoff to code mode, a summary
 * in a new chat. It opens on the first one's words, so what the app knows about
 * those words, and the limits the first chat was under, hold in it too. Without
 * this a page, an email or a secret read in the first chat was read by nobody
 * in the second, and a limited chat was free once forked.
 *
 * Every kind of per-chat protection that must follow is passed on here, once.
 * chat-goes-on.stores.test.ts lists every per-chat store the app has, and fails
 * until a new one is passed on here or says there why it stays behind. Each is
 * a copy: lifted in one chat, it stands in the other. The first is not changed.
 *
 *  - private chat (session/private-session.ts): never released.
 *  - outside content (data-lineage/external.ts): never released.
 *  - sensitive reads (data-lineage/taint.ts): a declassified read is gone from
 *    the first chat, so there is nothing of it to pass on; one still running
 *    has given the first chat nothing yet, and will give this one nothing.
 *    A handoff's brief changed on disk since it began is marked by its own text
 *    (routes/sessions-fork.ts).
 *  - private reads (data-lineage/private-content.ts), with the links pages
 *    showed. No yes the user gave goes along: it was for the chat it was in.
 *  - session policy (session/policy.ts): as it stands now; one the user put
 *    back to default limits nothing.
 *  - plan mode, the user's Plan toggle (instruction-ledger/plan-mode.ts).
 *  - a caught canary (threat/canaries.ts): outside calls stay paused until an
 *    /approve in this chat too.
 *  - a planted-looking instruction (tool-execution/injection-exposure.ts): until
 *    the user next writes, as in the first chat.
 *  - a personal agent's limits (session/agent-binding.ts): its tools, stored
 *    secrets, connectors, mailboxes and browser. They are read off whose chat it
 *    is, so this is another chat with that agent. What the user let the agent
 *    do without asking does not go along: this chat asks. Nor is it the agent's
 *    standing chat: notes, runs and its place in the lists stay with that one.
 *
 * Not for a worker, a run or a chat that only gets a brief to act on: those
 * inherit through canonical-loop/delegated-session-lineage.ts.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isEnforcedPlanMode, setEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { continuePrivateContent } from "../data-lineage/private-content.js";
import { propagateExternalIngestion } from "../data-lineage/external.js";
import { continueTaint } from "../data-lineage/index.js";
import { isSessionBreached, markSessionBreach } from "../threat/canaries.js";
import { inheritInjectionExposure } from "../tool-execution/injection-exposure.js";
import { humanMessageCount } from "../tool-execution/unnamed-delete-gate.js";
import { agentBindings } from "./agent-binding.js";
import { continueSessionPolicy } from "./policy.js";
import { keepCopyPrivate } from "./private-session.js";

export interface ChatOpening {
  /** What the new chat opens on. */
  messages: readonly ChatCompletionMessageParam[];
  /** The app sends its first message, so that one is not the user writing. */
  appSpeaksFirst?: boolean;
}

/** Call it before the new chat holds any of the first one's words. */
export function chatGoesOnFrom(firstId: string, nextId: string, opening: ChatOpening): void {
  keepCopyPrivate(firstId, nextId);
  agentBindings().setContinued(nextId, firstId);
  propagateExternalIngestion(firstId, nextId);
  continueTaint(firstId, nextId);
  continuePrivateContent(firstId, nextId);
  continueSessionPolicy(firstId, nextId);
  if (isEnforcedPlanMode(firstId)) setEnforcedPlanMode(nextId, true);
  if (isSessionBreached(firstId)) markSessionBreach(nextId);
  inheritInjectionExposure(firstId, nextId, humanMessageCount(opening.messages) + (opening.appSpeaksFirst ? 1 : 0));
}
