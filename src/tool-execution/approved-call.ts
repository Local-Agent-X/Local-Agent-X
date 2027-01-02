// Run a call the user approved from the inbox: once, through the whole
// pipeline, as the run that parked it would have run it. The inbox
// (src/inbox/approvals.ts) decides WHETHER it runs; this decides HOW.
//
// It is an out-of-turn caller of executeToolCalls, like routes/mcp.ts and the
// memory canary, and no gate is skipped. The user's yes is a one-shot grant on
// the ApprovalManager for exactly this call in its session; the gates that
// would park, refuse or prompt for want of a person consume it
// (deferred-call.ts takeOwnerYes). Every other gate judges the call now:
// policy and kill switches as they stand today, the run rules, RBAC as the role the run
// dispatched with (never the user's), the threat engine. The grant is revoked
// when the dispatch returns, consumed or not, so it cannot outlive it.

import type { DeferredCallRecord } from "../inbox/types.js";
import type { ServerEvent, ToolDefinition } from "../types.js";
import type { SecurityLayer } from "../security/index.js";
import type { ToolPolicy } from "../tool-policy/index.js";
import type { ThreatEngine } from "../threat/threat-engine.js";
import type { RBACManager } from "../rbac.js";
import { getApprovalManager } from "../approval-manager.js";
import { unifiedRegistry } from "../tools/registry.js";
import { withoutResultHeader } from "../tools/result-helpers.js";
import { toolMessageBlock, toolMessageMetadata, toolMessageStatus } from "./tool-message-carry.js";
import { executeToolCalls } from "./execute-tool.js";
import { readAskRecords } from "./standing-asks.js";
import { yesTo } from "./owner-yes.js";
import { askedInOldDraft } from "./old-draft.js";
import type { ApprovedCallOutcome } from "../inbox/approvals.js";
import { tighterProfile, type ProfileName } from "../autonomy/profiles.js";
import { loadAutonomyRulesProfile, sessionProfilePin, withCallProfile } from "../autonomy/profile-store.js";
import { chatProfileFor } from "../autonomy/chat-profile.js";
import { withCallWorkRoot } from "../workspace/paths.js";

export interface ApprovedCallDeps {
  /** The server's tool catalog. */
  tools: ToolDefinition[];
  security: SecurityLayer;
  toolPolicy?: ToolPolicy;
  rbac?: RBACManager;
  threatEngine?: ThreatEngine;
  onEvent?: (event: ServerEvent) => void;
  /** The profile a scheduled job is set to now; undefined when it has none or
   *  is gone. */
  jobProfile?: (jobId: string) => ProfileName | undefined;
}

/**
 * The profile the call is judged under, when its run had one of its own or its
 * job has one now; undefined leaves the user's general one. The user may have
 * tightened the job or the run's chat, taken its profile away or removed it
 * since: the tighter of then and now holds.
 */
function profileOf(call: DeferredCallRecord, jobProfile: ApprovedCallDeps["jobProfile"]): ProfileName | undefined {
  const jobId = call.pin?.jobId ?? call.cronJobId;
  const now = jobId ? jobProfile?.(jobId) : undefined;
  if (!call.pin && !now) return undefined;
  const held = tighterProfile(call.pin?.profile ?? loadAutonomyRulesProfile(), now ?? loadAutonomyRulesProfile());
  const chosen = chatProfileFor({ sessionId: call.sessionId, operationId: call.opId, callContext: call.callContext });
  return chosen ? tighterProfile(held, chosen) : held;
}

/** Run the call under the profile and in the folder its run had, for this call
 *  alone: two calls of one run approved together each keep theirs, and nothing
 *  is left on the session after. A run of this session that has a profile now
 *  keeps that one. */
function asItsRun<R>(call: DeferredCallRecord, jobProfile: ApprovedCallDeps["jobProfile"], fn: () => Promise<R>): Promise<R> {
  const { sessionId, workRoot } = call;
  if (!sessionId) return fn();
  const profile = profileOf(call, jobProfile), jobId = call.pin?.jobId ?? call.cronJobId;
  const pin = sessionProfilePin(sessionId) ?? (profile ? { profile, ...(jobId ? { jobId } : {}) } : undefined);
  return withCallProfile(sessionId, pin, () => (workRoot ? withCallWorkRoot(sessionId, workRoot, fn) : fn()));
}

/** The tool a stored call names, from the catalog or the registry of tools a
 *  run can load by name; undefined when it was renamed or removed. */
export function resolveApprovedTool(name: string, tools: ToolDefinition[]): ToolDefinition | undefined {
  return tools.find((tool) => tool.name === name) ?? unifiedRegistry.get(name);
}

/** Dispatch the approved call once. `shown` is the inbox item's text as the
 *  user read it: their yes answers the reasons it gave, and a gate with another
 *  asks again. Returns the call's status and its text for the user's inbox. */
export async function dispatchApprovedCall(
  call: DeferredCallRecord,
  itemId: string,
  shown: string,
  deps: ApprovedCallDeps,
): Promise<ApprovedCallOutcome> {
  const toolMap = new Map(deps.tools.map((tool) => [tool.name, tool]));
  const tool = resolveApprovedTool(call.toolName, deps.tools);
  if (tool) toolMap.set(tool.name, tool);
  const grants = getApprovalManager().callGrants;
  const asks = readAskRecords(call.asks);
  const asked = asks || call.asks !== undefined ? { asks: asks ?? [] } : askedInOldDraft(call, shown);
  const given = yesTo({ id: `grant-${itemId}`, call: `inbox-${itemId}`, ...asked }, shown);
  try {
    grants.grant(call.sessionId || "default", call.toolName, call.args, given, shown);
    const msgs = await asItsRun(call, deps.jobProfile, () => executeToolCalls(
      [{ id: `inbox-${itemId}`, name: call.toolName, arguments: JSON.stringify(call.args) }],
      toolMap, deps.security, deps.toolPolicy, deps.threatEngine, deps.rbac, call.callerRole,
      call.sessionId, deps.onEvent, undefined, undefined, call.runId, call.opId, call.callContext,
    ));
    const toolMsg = msgs.find((m) => m.role === "tool");
    if (!toolMsg) return { status: "error", text: "The call produced no result." };
    const rendered = typeof toolMsg.content === "string" ? toolMsg.content : "";
    // The user reads this, not the model: the header and the model's next-step
    // line go, the user hint and the result stay.
    const text = withoutResultHeader(rendered).split("\n").filter((line) => !line.startsWith("Recovery: ")).join("\n");
    const waitsIn = toolMessageBlock(toolMsg)?.deferredTo, { stillAsks, tryLater } = toolMessageMetadata(toolMsg) ?? {};
    return {
      status: toolMessageStatus(toolMsg), text,
      ...(waitsIn ? { waitsIn } : typeof stillAsks === "string" ? { stillAsks } : typeof tryLater === "string" ? { tryLater } : {}),
    };
  } finally {
    grants.revoke(given.id);
  }
}
