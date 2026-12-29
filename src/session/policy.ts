/**
 * Session-Scoped Security Policies
 *
 * Allows per-session security overrides without changing global config.
 * Users can start a "high security" session (no bash, no browser) or
 * a "dev mode" session (more permissive for coding).
 *
 * Policies are ephemeral — they die with the session. No persistence.
 */

import { changesOnlyStepList, closesTurn, hasCapability, policyRowOf, type CapabilityClass } from "../tool-registry.js";
import { boundAgentToolRefusal } from "./agent-binding.js";
import { declareProcessLocalState } from "./process-local-state.js";

export type PolicyPreset = "default" | "high-security" | "dev-mode" | "read-only";

export interface SessionPolicy {
  preset: PolicyPreset;
  /** Capability classes this session refuses, judged per call. */
  blockedClasses: readonly CapabilityClass[];
  allowedTools: Set<string>; // If non-empty, ONLY these tools allowed (whitelist mode)
}

// A preset blocks CAPABILITY CLASSES, each judged for the call in hand
// (hasCapability with its args), so every synonym is covered by its own policy
// row — bash's process_* family, write's edit_lines / multi_edit / bulk_replace
// / delete_file and ari_file, the document tools' write actions, every sender in
// the egress class — and a spreadsheet read is not refused as a write.
const PRESETS: Record<PolicyPreset, readonly CapabilityClass[]> = {
  "default": [],
  "high-security": ["shell", "egress"],
  "dev-mode": [],
  "read-only": ["shell", "egress", "workspace-write"],
};

const CLASS_VERB: Record<CapabilityClass, string> = {
  "shell": "runs commands",
  "egress": "sends data off this computer",
  "workspace-write": "writes files",
  "sensitive-read": "reads sensitive content",
};

// Active policies per session
const sessionPolicies = new Map<string, SessionPolicy>();
declareProcessLocalState("session policy", (sessionId) => sessionPolicies.has(sessionId));

/** The tool limits a worker is held to: worker session → the session it works
 *  for → that one's limits. Kept apart from the worker's own policy so they end
 *  with that work, and so that two limits with nothing in common allow nothing:
 *  in SessionPolicy.allowedTools an empty list means no limit. */
const workerToolLimits = new Map<string, Map<string, ReadonlyArray<ReadonlySet<string>>>>();
declareProcessLocalState("a job's tool limit", (sessionId) => workerToolLimits.has(sessionId));

export function setSessionPolicy(sessionId: string, preset: PolicyPreset): SessionPolicy {
  const policy: SessionPolicy = { preset, blockedClasses: PRESETS[preset], allowedTools: new Set() };
  sessionPolicies.set(sessionId, policy);
  return policy;
}

export function getSessionPolicy(sessionId: string): SessionPolicy {
  return sessionPolicies.get(sessionId) || { preset: "default", blockedClasses: PRESETS["default"], allowedTools: new Set() };
}

export function clearSessionPolicy(sessionId: string): void {
  sessionPolicies.delete(sessionId);
}

/** The same conversation goes on in another session (session/chat-goes-on.ts)
 *  under the same preset, unless the user already gave that session one that
 *  blocks as much. The whitelist stays behind: it is the running job's, taken
 *  off when the job ends, and nothing would take it off the copy. */
export function continueSessionPolicy(fromSessionId: string, toSessionId: string): void {
  const from = sessionPolicies.get(fromSessionId);
  if (!from || from.blockedClasses.every((cls) => getSessionPolicy(toSessionId).blockedClasses.includes(cls))) return;
  const { allowedTools } = getSessionPolicy(toSessionId);
  setSessionPolicy(toSessionId, from.preset).allowedTools = allowedTools;
}

/** Does `fromSessionId`'s preset block a class that `toSessionId`'s lets through? */
export function sessionPolicyHoldsBackMore(toSessionId: string, fromSessionId: string): boolean {
  const { blockedClasses } = getSessionPolicy(toSessionId);
  return getSessionPolicy(fromSessionId).blockedClasses.some((cls) => !blockedClasses.includes(cls));
}

/** Every tool limit on this session: its own, as a job, and those of the work it does as a worker. */
function toolLimitsOn(sessionId: string): ReadonlySet<string>[] {
  const { allowedTools } = getSessionPolicy(sessionId);
  return [...(allowedTools.size > 0 ? [allowedTools] : []), ...[...(workerToolLimits.get(sessionId)?.values() ?? [])].flat()];
}

/** Is this session held to a job's tools? */
export function hasToolLimit(sessionId: string): boolean {
  return toolLimitsOn(sessionId).length > 0;
}

/** A worker of a job with a tool limit (session/passed-on-protections.ts) is
 *  under that limit too: "its runs may use only" is said of the job's work,
 *  whoever does it. Until endWorkerToolLimit, also when the job ends first. */
export function limitWorkerTools(fromSessionId: string, workerSessionId: string): void {
  const limits = toolLimitsOn(fromSessionId).map((tools) => new Set(tools));
  if (limits.length === 0) return;
  const held = workerToolLimits.get(workerSessionId) ?? new Map<string, ReadonlyArray<ReadonlySet<string>>>();
  workerToolLimits.set(workerSessionId, held.set(fromSessionId, limits));
}

/** The worker's work for `fromSessionId` has ended, and that one's tool limit with it. */
export function endWorkerToolLimit(fromSessionId: string, workerSessionId: string): void {
  const held = workerToolLimits.get(workerSessionId);
  if (held?.delete(fromSessionId) && held.size === 0) workerToolLimits.delete(workerSessionId);
}

/** This session does its own work, not a job's: no job's tool limit is on it, nor
 *  on what it starts. */
export function dropWorkerToolLimits(sessionId: string): void {
  workerToolLimits.delete(sessionId);
}

/** Is this tool outside a limit this worker is held to? What any run needs to
 *  keep its steps, to close and to load a tool it holds stays: none of it does
 *  the job's work, and a load is held to the limit (canonical-loop/tool-augmentation.ts). */
export function outsideWorkerToolLimit(sessionId: string, toolName: string): boolean {
  const held = workerToolLimits.get(sessionId);
  if (!held || changesOnlyStepList(toolName) || closesTurn(toolName) || toolName === "tool_search") return false;
  return [...held.values()].flat().some((tools) => !tools.has(toolName));
}

/** Set a tool whitelist on a session (used by skill restrictions). Stores the policy if not already stored. */
export function setSessionAllowedTools(sessionId: string, tools: Set<string>): void {
  let policy = sessionPolicies.get(sessionId);
  if (!policy) {
    policy = { preset: "default", blockedClasses: PRESETS["default"], allowedTools: new Set() };
    sessionPolicies.set(sessionId, policy);
  }
  policy.allowedTools = tools;
}

/** Clear the tool whitelist on a session (restores full tool access). */
export function clearSessionAllowedTools(sessionId: string): void {
  const policy = sessionPolicies.get(sessionId);
  if (policy) policy.allowedTools = new Set();
}

/**
 * Check if a tool call is allowed by session policy.
 * Returns null if allowed, or a reason string if blocked.
 */
export function checkSessionPolicy(sessionId: string, toolName: string, args?: Record<string, unknown>): string | null {
  // A personal agent's chat holds only that agent's tools: the schema already
  // leaves the rest out (hiddenForSession), and a call by name stops here. So
  // does a connector's request to a host that is not that connector's.
  const notTheAgents = boundAgentToolRefusal(toolName, sessionId, args);
  if (notTheAgents) return `Blocked: ${notTheAgents}`;

  const policy = getSessionPolicy(sessionId);

  // Whitelist mode: if allowedTools is non-empty, only those are permitted
  if ((policy.allowedTools.size > 0 && !policy.allowedTools.has(toolName)) || outsideWorkerToolLimit(sessionId, toolName)) {
    return `Blocked by session policy (${policy.preset}): tool "${toolName}" not in allowed list`;
  }

  const blocked = policy.blockedClasses.find((cls) => hasCapability(toolName, cls, args));
  if (blocked) {
    return `Blocked by session policy (${policy.preset}): this "${toolName}" call ${CLASS_VERB[blocked]}`;
  }

  // A build, a mission and a change to the app run on outside this session, with
  // workers of their own that no preset reaches, so they are refused at the start.
  const outside = policy.blockedClasses.length > 0 ? workBeyondSession(toolName, policy, args) : undefined;
  if (outside) return `Blocked by session policy (${policy.preset}): this "${toolName}" call starts ${outside}, which would not be held to it`;

  return null; // Allowed
}

/** What this call sets going that the session's preset would not hold: read off
 *  the tool's policy row. Removing a mission sets nothing going. */
function workBeyondSession(toolName: string, policy: SessionPolicy, args?: Record<string, unknown>): string | undefined {
  const row = policyRowOf(toolName);
  if (row?.startsBuild) return row.startsBuild.what;
  if (row?.schedulesWork && !row.schedulesWork.whenArg && row.risk !== "destructive") return row.schedulesWork.what;
  const change = row?.changesApp;
  if (change && policy.blockedClasses.includes("workspace-write") && (!change.forActions || change.forActions.includes(String(args?.action ?? "")))) return `a change to ${change.what}`;
  return undefined;
}

export function listPresets(): PolicyPreset[] {
  return Object.keys(PRESETS) as PolicyPreset[];
}
