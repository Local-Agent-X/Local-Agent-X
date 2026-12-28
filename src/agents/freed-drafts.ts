/**
 * Drafts an agent no longer needs to wait on. A personal agent's run that hit
 * an action it had to ask about left the call in the inbox as a draft. When
 * the user then sets the agent (or that draft's job) free for that kind of
 * action, the draft is stale: the user has already said yes to the kind, and
 * the agent, told that a held call has not happened and must not be retried,
 * would otherwise wait on it for good (a scheduled agent stopped at three old
 * file drafts after its job was freed to write files, 2026-12-19).
 *
 * A draft closes only when every reason it was parked for would be settled
 * now with nobody asked, judged by the run that parked it. The reasons are the
 * ones the gates recorded on it (inbox DeferredCallRecord `asks`). It used to
 * close by its tool's kind alone: an order waiting for a yes closed with the
 * browser's drafts, and so did a first message to a stranger (2026-12-27). A
 * draft whose reasons are missing or unreadable, and one the user has edited,
 * stays open: nothing says it is settled.
 *
 * Closed drafts are never run: a call made against a past state of the agent's
 * work is not replayed. The agent's next run makes it again, freed, if the
 * work still needs it, and is told which drafts still wait (personal-runs.ts).
 */
import { decisionDenies, decisionRequiresPrompt, getRiskDecision } from "../approval-decision.js";
import { commandAnswer, type WorkRef } from "../autonomy/agent-in-command.js";
import { inboxStore } from "../inbox/index.js";
import type { StoredInboxItem } from "../inbox/types.js";
import { boundAgentFreedoms } from "../session/agent-binding.js";
import { readAskRecords, strongestConsent } from "../tool-execution/standing-asks.js";
import type { AskRecord } from "../tool-execution/owner-yes.js";

/** Would each of these be settled now with no person asked, for the personal
 *  agent whose session this is? The same answers the live call gets: Agent in
 *  Command's, the profile's for a risk, and the agent's own two switches. None
 *  of them ever settles a floor kind (standing-asks.ts). */
function settledToday(asks: readonly AskRecord[], work: WorkRef): boolean {
  const freed = boundAgentFreedoms(work.sessionId);
  if (!freed) return false;
  if (commandAnswer(strongestConsent(asks), work) === "run") return true;
  return asks.every((ask) => {
    switch (ask.kind) {
      case "profile": {
        const decision = getRiskDecision(ask.risk!, work.sessionId, { operationId: work.operationId, callContext: work.callContext });
        return !decisionDenies(decision) && !decisionRequiresPrompt(decision);
      }
      case "first-contact": return freed.firstContact;
      case "private-content": return freed.privateToPublic;
      default: return false;
    }
  });
}

const draftOf = (item: StoredInboxItem, agentId: string) =>
  item.kind === "approval" && item.from?.agentId === agentId ? item.deferredCall : undefined;

/** Close the agent's open drafts that the run which parked them could now
 *  make without asking. Returns how many were closed. */
export function closeFreedDrafts(agentId: string): number {
  return inboxStore().resolveWhere((item) => {
    const call = draftOf(item, agentId);
    if (!call || item.editedFrom) return false;
    const asks = readAskRecords(call.asks);
    return asks !== null && settledToday(asks, { sessionId: call.sessionId, operationId: call.opId, callContext: call.callContext });
  });
}

/** The agent's drafts still waiting for the user, counted by tool. Only that:
 *  a draft's arguments, title and reason can quote a page or a mail, and this
 *  goes into a run's instructions. */
export function waitingDrafts(agentId: string): Array<{ tool: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of inboxStore().list()) {
    const call = item.resolvedAt === undefined && item.dismissedAt === undefined ? draftOf(item, agentId) : undefined;
    if (call) counts.set(call.toolName, (counts.get(call.toolName) ?? 0) + 1);
  }
  return [...counts].map(([tool, count]) => ({ tool, count })).sort((a, b) => a.tool.localeCompare(b.tool));
}
