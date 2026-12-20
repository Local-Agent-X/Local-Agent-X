/**
 * Drafts an agent no longer needs to wait on. A personal agent's run that hit
 * an action it had to ask about left the call in the inbox as a draft. When
 * the user then sets the agent (or that draft's job) free for that kind of
 * action, the draft is stale: the user has already said yes to the kind, and
 * the agent, told that a held call has not happened and must not be retried,
 * would otherwise wait on it for good (a scheduled agent stopped at three old
 * file drafts after its job was freed to write files, 2026-12-19).
 *
 * Those drafts are closed, never run: a call made against a past state of the
 * agent's work is not replayed. The agent's next run makes it again, freed,
 * if the work still needs it (personal-runs.ts tells it so). Putting the agent
 * in command closes every draft but a payment's.
 */
import { classifyToolRisk } from "../autonomy/risk.js";
import { inboxStore } from "../inbox/index.js";
import { boundAgentFreedoms } from "../session/agent-binding.js";

/** Close the agent's open drafts that the run which parked them could now
 *  make without asking. Returns how many were closed. */
export function closeFreedDrafts(agentId: string): number {
  return inboxStore().resolveWhere((item) => {
    const call = item.deferredCall;
    if (item.kind !== "approval" || !call || item.from?.agentId !== agentId) return false;
    const freed = boundAgentFreedoms(call.sessionId);
    if (!freed) return false;
    const risk = classifyToolRisk(call.toolName);
    return freed.inCommand ? risk !== "money" : freed.risks.includes(risk);
  });
}
