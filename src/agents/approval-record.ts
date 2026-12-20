/**
 * What the user answered to each personal agent's drafts: per agent, job and
 * kind of action, how many they approved as written, approved after changing,
 * and declined, and how many in a row were approved as written.
 *
 * The record is the app's own (written where the user answers, routes/inbox.ts),
 * never the agent's account of itself. After a clean run of approvals for one
 * kind of action the app suggests letting the agent do that without asking.
 * It only ever suggests the kinds in FREEABLE_ACTIONS, and never running
 * commands: a freed shell reaches everything this computer can, so the user
 * turns it on themself (or approves it on the agent's creation card), the same
 * as deleting, a first message to someone new and sharing private content.
 * The planted-instruction rule has no switch at all.
 * A suggestion changes nothing; the user frees the agent in its settings.
 */
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { createJsonStore } from "../util/json-store.js";
import { classifyToolRisk } from "../autonomy/risk.js";
import { agentBindings, boundAgentFreedoms, boundAgentJobOf } from "../session/agent-binding.js";
import { inboxFreeSuggestion } from "../inbox/producers.js";
import { noteDraftCorrection } from "./draft-corrections.js";
import type { StoredInboxItem } from "../inbox/types.js";
import type { ToolRisk } from "../tool-registry.js";
import { FREEABLE_ACTIONS, type FreeableAction } from "./types.js";

/** Approvals as written, in a row, before the app suggests freeing that kind
 *  of action. A change or a decline starts the count again. */
export const CLEAN_APPROVALS_TO_SUGGEST = 10;

export type DraftAnswer = "approved" | "edited" | "declined";

export interface ApprovalTally {
  approved: number;
  edited: number;
  declined: number;
  /** Approved as written, in a row, up to now. */
  streak: number;
  /** A suggestion was made for this run of approvals; the next one waits for
   *  a new run. */
  suggested?: boolean;
}

/** One line of an agent's record: a job (absent: its chat) and a kind of action. */
export interface ApprovalRecordRow extends ApprovalTally {
  jobId?: string;
  action: ToolRisk;
}

interface RecordFile extends Record<string, unknown> {
  agents: Record<string, Record<string, ApprovalTally>>;
}

const CHAT = "chat";
const store = createJsonStore<RecordFile>(() => join(getLaxDir(), "agent-approvals.json"), { defaults: () => ({ agents: {} }) });
const rowKey = (jobId: string | undefined, action: ToolRisk): string => `${jobId ?? CHAT}:${action}`;
/** A kind the app may suggest freeing: every freeable kind but the shell. */
const isFreeable = (action: ToolRisk): action is FreeableAction =>
  action !== "shell" && (FREEABLE_ACTIONS as readonly string[]).includes(action);

export interface FreeSuggestion {
  agentId: string;
  jobId?: string;
  action: FreeableAction;
  streak: number;
}

/** Count one answer. Returns the suggestion it earned, when the kind of action
 *  can be suggested and this answer completed a clean run. */
export function recordDraftAnswer(a: { agentId: string; jobId?: string; action: ToolRisk; answer: DraftAnswer }): FreeSuggestion | null {
  let earned = false;
  let streak = 0;
  store.mutate((draft) => {
    const rows = (draft.agents[a.agentId] ??= {});
    const tally = (rows[rowKey(a.jobId, a.action)] ??= { approved: 0, edited: 0, declined: 0, streak: 0 });
    tally[a.answer] += 1;
    if (a.answer !== "approved") { tally.streak = 0; delete tally.suggested; return; }
    tally.streak += 1;
    streak = tally.streak;
    earned = isFreeable(a.action) && tally.streak >= CLEAN_APPROVALS_TO_SUGGEST && !tally.suggested;
    if (earned) tally.suggested = true;
  });
  return earned && isFreeable(a.action) ? { agentId: a.agentId, ...(a.jobId ? { jobId: a.jobId } : {}), action: a.action, streak } : null;
}

/** An agent's record, for its settings. */
export function approvalRecordOf(agentId: string): ApprovalRecordRow[] {
  return Object.entries(store.load().agents[agentId] ?? {}).map(([key, tally]) => {
    const [job, action] = key.split(":") as [string, ToolRisk];
    return { ...(job === CHAT ? {} : { jobId: job }), action, ...tally };
  });
}

/** Forget everything about an agent that was deleted. */
export function forgetApprovalRecord(agentId: string): void {
  if (!(agentId in store.load().agents)) return;
  store.mutate((draft) => { delete draft.agents[agentId]; });
}

/** What each kind of action is, as a sentence says it. */
const ACTION_WORDS: Record<FreeableAction, { doing: string; drafts: string }> = {
  "external-comms": { doing: "send messages", drafts: "messages" },
  "network-write": { doing: "make changes in your connected services", drafts: "changes" },
  "workspace-write": { doing: "write files", drafts: "file changes" },
  shell: { doing: "run commands on this computer", drafts: "commands" },
  publish: { doing: "publish", drafts: "posts" },
};

/**
 * The user answered a personal agent's draft (the inbox's Approve or Decline):
 * count it, and suggest freeing that kind of action when the count earns it
 * and the agent is not already free to. Never throws: this rides the answer.
 */
export function noteDraftAnswer(item: StoredInboxItem, answer: "approved" | "declined"): void {
  const call = item.deferredCall;
  if (!call || !item.from) return;
  // What the user changed in the draft before approving it is kept as a note
  // of the agent's (draft-corrections.ts).
  if (answer === "approved" && item.editedFrom) {
    void noteDraftCorrection({ id: item.from.agentId, name: item.from.name }, call.toolName, item.editedFrom, call.args);
  }
  try {
    const jobId = boundAgentJobOf(call.sessionId);
    const suggestion = recordDraftAnswer({
      agentId: item.from.agentId,
      ...(jobId ? { jobId } : {}),
      action: classifyToolRisk(call.toolName),
      answer: answer === "declined" ? "declined" : item.editedFrom ? "edited" : "approved",
    });
    if (!suggestion) return;
    // Asked of the run that parked the draft: an agent already free to (the
    // draft waited for another reason), or one that is gone, gets no suggestion.
    const freedoms = boundAgentFreedoms(call.sessionId);
    if (!freedoms || freedoms.risks.includes(suggestion.action)) return;
    const words = ACTION_WORDS[suggestion.action];
    inboxFreeSuggestion({
      from: item.from,
      key: `${suggestion.agentId}:${rowKey(suggestion.jobId, suggestion.action)}`,
      doing: words.doing,
      drafts: words.drafts,
      streak: suggestion.streak,
      chatId: agentBindings().chatOf(suggestion.agentId),
    });
  } catch {
    // The answer itself stands; a lost count only delays a suggestion.
  }
}
