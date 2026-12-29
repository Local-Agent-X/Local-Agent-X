/**
 * Session → owner registry.
 *
 * At the browser tool layer the only trusted identity is `args._sessionId`
 * (stamped in tool-execution/resolve-tool.ts). There is no map from a session
 * to the agent that owns it, nor to the root chat whose tabs it should
 * drive. This registry adds exactly that — a small in-memory map populated at
 * the run-prep sites (agent runs in server/handler-events.ts, scheduled runs in
 * background-jobs/cron-runner.ts). Main-chat sessions are left unregistered and
 * resolve to the "default" profile.
 *
 * The three-rung profile precedence (per-run override → per-project roster →
 * agent template default) is resolved UPSTREAM, where the definition, roster,
 * and invoke options are available.
 */

import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { getTaintSummary, propagateTaint } from "../data-lineage/index.js";
import { getSessionCanaries, registerSessionCanaries } from "../threat/canaries.js";
import {
  browserContainerRelayActivated,
  CONTAINER_BROWSER_ACTING_SESSION,
  CONTAINER_BROWSER_OWNER_SESSION,
} from "./container-bridge-transport.js";
import { BROWSER_PARTITION_PREFIX } from "../desktop-contract/browser-bridge.js";
import { boundAgentBrowser } from "../session/agent-binding.js";
import { declareProcessLocalState } from "../session/process-local-state.js";

export const DEFAULT_BROWSER_SESSION_ID = "default";

/**
 * Whose sign-ins a session's browser carries. "signed-in" is the user's own
 * agent browser profile (every chat, and the default before this existed);
 * "job" is a scheduled job's own profile, one per job, persisted across its
 * runs, with none of the user's logins in it; "agent" is a personal agent's
 * own profile, one per agent, shared by its chat and its runs, likewise with
 * none of the user's logins; "run" is one worker run's own (a worker kind's,
 * a build's), fresh and signed out, wiped when the run ends (owner's ruling
 * 2026-12-13: a worker browses, never on the user's sign-ins). The cron
 * runner registers a job's profile with
 * its run session; a personal agent's is read from its binding
 * (session/agent-binding.ts); instance.ts applies either on both backends (the
 * in-app view's partition, the CDP arm's dedicated Chrome profile dir).
 */
export type BrowserProfile = { kind: "signed-in" } | { kind: "job"; jobId: string } | { kind: "agent"; agentId: string } | { kind: "run"; runId: string };

/** A profile of its own: a job's or a personal agent's, never the user's. */
export type OwnBrowserProfile = Exclude<BrowserProfile, { kind: "signed-in" }>;

export const SIGNED_IN_BROWSER_PROFILE: BrowserProfile = { kind: "signed-in" };

/** The profile a scheduled job's runs browse on, unless the job opted into
 *  the user's signed-in browser (CronJob.useSignedInBrowser). */
export function jobBrowserProfile(jobId: string, useSignedInBrowser: boolean | undefined): BrowserProfile {
  return useSignedInBrowser === true ? SIGNED_IN_BROWSER_PROFILE : { kind: "job", jobId };
}

const safeOwnerId = (id: string): string => id.replace(/[^A-Za-z0-9_-]/g, "-");

/** The in-app partition a job's views live on: the desktop refuses any name
 *  outside the profile namespace (browser-partition.ts). */
export function jobBrowserPartition(jobId: string): string {
  return `${BROWSER_PARTITION_PREFIX}job-${safeOwnerId(jobId)}`;
}

/** The CDP arm's Chrome profile dir for a job, under the data dir. Removed,
 *  with the partition, only by clearOwnBrowserProfile (job-browser-profile.ts). */
export function jobBrowserProfileDir(jobId: string): string {
  return join(getLaxDir(), "browser-job-profiles", safeOwnerId(jobId));
}

/** The same pair for a personal agent's own profile. */
export function agentBrowserPartition(agentId: string): string {
  return `${BROWSER_PARTITION_PREFIX}agent-${safeOwnerId(agentId)}`;
}

export function agentBrowserProfileDir(agentId: string): string {
  return join(getLaxDir(), "browser-agent-profiles", safeOwnerId(agentId));
}

/** A worker run's own profile, under the data dir like the others. */
export function runBrowserProfileDir(runId: string): string {
  return join(getLaxDir(), "browser-run-profiles", safeOwnerId(runId));
}

/** Each own profile's owner, by kind: its id and where its pair lives. */
function ownerOf(profile: OwnBrowserProfile): { id: string; partition: string; dir: string } {
  switch (profile.kind) {
    case "job": return { id: profile.jobId, partition: jobBrowserPartition(profile.jobId), dir: jobBrowserProfileDir(profile.jobId) };
    case "agent": return { id: profile.agentId, partition: agentBrowserPartition(profile.agentId), dir: agentBrowserProfileDir(profile.agentId) };
    case "run": return { id: profile.runId, partition: `${BROWSER_PARTITION_PREFIX}run-${safeOwnerId(profile.runId)}`, dir: runBrowserProfileDir(profile.runId) };
  }
}

/** One owner's profile, as a key: a job and an agent of the same id are two. */
export function ownBrowserProfileKey(profile: OwnBrowserProfile): string {
  return `${profile.kind}:${ownerOf(profile).id}`;
}

export function ownBrowserPartition(profile: OwnBrowserProfile): string {
  return ownerOf(profile).partition;
}

export function ownBrowserProfileDir(profile: OwnBrowserProfile): string {
  return ownerOf(profile).dir;
}

let jobExists: (jobId: string) => boolean = () => true;
/** Profile key → how many wipes of that profile are under way. */
const profilesBeingCleared = new Map<string, number>();

/** The server's answer to "is this job still scheduled" (registerCronRunner):
 *  a deleted job's profile never opens again, so a run its delete aborted
 *  cannot relaunch a browser that writes the profile back after the wipe. */
export function setJobExistsCheck(check: (jobId: string) => boolean): void { jobExists = check; }

/** Hold a profile shut while clearOwnBrowserProfile wipes it. */
export function holdBrowserProfileShut(profile: OwnBrowserProfile): () => void {
  const key = ownBrowserProfileKey(profile);
  profilesBeingCleared.set(key, (profilesBeingCleared.get(key) ?? 0) + 1);
  return () => {
    const left = (profilesBeingCleared.get(key) ?? 1) - 1;
    if (left > 0) profilesBeingCleared.set(key, left);
    else profilesBeingCleared.delete(key);
  };
}

/** May a browser open on this profile now? Checked when a backend is minted on
 *  it and again when its Chrome launches (instance.ts). A job's also needs the
 *  job to exist still. A deleted personal agent's sessions hold no browser
 *  tool at all (session/agent-binding.ts fails shut), so nothing opens its. */
export function ownBrowserProfileOpen(profile: OwnBrowserProfile): boolean {
  if (profilesBeingCleared.has(ownBrowserProfileKey(profile))) return false;
  return profile.kind === "job" ? jobExists(profile.jobId) : true;
}

export function assertOwnBrowserProfileOpen(profile: OwnBrowserProfile): void {
  if (!ownBrowserProfileOpen(profile)) throw new BrowserProfileShutError(profile);
}

export class BrowserProfileShutError extends Error {
  constructor(profile: OwnBrowserProfile) {
    super(profile.kind === "job"
      ? `The browser profile of scheduled job ${profile.jobId} is shut: the job was deleted, or its sign-ins are being cleared`
      : profile.kind === "run" ? "This run's browser is shut: the run has ended" : "This agent's browser is shut for a moment: its sign-ins are being cleared");
    this.name = "BrowserProfileShutError";
  }
}

export interface SessionOwner {
  /** Agent definition id that owns this session, when a spawned agent (not
   *  main chat) drives it. */
  agentId?: string;
  /** Canonical chat/root session whose tabs this acting session drives. */
  browserSessionId?: string;
  /** The sign-ins the session's browser carries; the user's own when unset. */
  browserProfile?: BrowserProfile;
  /** The chat this session works for, when it was started on another's
   *  behalf, flattened to the root. Kept apart from `browserSessionId`: a job
   *  run drives a browser of its own (server/handler-events.ts), and when the
   *  work claims read "works for that chat" off the browser field, every build
   *  worker read as another agent in its own chat's files (2026-12-16). */
  errandRootId?: string;
}

const registry = new Map<string, SessionOwner>();
declareProcessLocalState("browser profile", (sessionId) => registry.get(sessionId)?.browserProfile !== undefined);
const aggregatedTaintCounts = new Map<string, number>();
const aggregatedCanarySignatures = new Map<string, string>();

/** Record (or merge into) the owner of a session. Fields left undefined don't
 *  clobber a value set by an earlier call. */
export function registerSessionOwner(sessionId: string, owner: SessionOwner): void {
  const key = sessionId || DEFAULT_BROWSER_SESSION_ID;
  const existing = registry.get(key) ?? {};
  const profile = owner.browserProfile ?? existing.browserProfile;
  const errandRootId = owner.errandRootId ?? existing.errandRootId;
  registry.set(key, {
    agentId: owner.agentId ?? existing.agentId,
    browserSessionId: owner.browserSessionId ?? existing.browserSessionId ?? key,
    ...(profile ? { browserProfile: profile } : {}),
    ...(errandRootId ? { errandRootId } : {}),
  });
}

/** A personal agent's session (its chat, or one of its runs) browses on the
 *  agent's own profile unless the user gave that agent the shared sign-ins. */
function boundAgentProfile(sessionId: string): BrowserProfile | undefined {
  const browser = boundAgentBrowser(sessionId);
  if (!browser) return undefined;
  return browser.own ? { kind: "agent", agentId: browser.agentId } : SIGNED_IN_BROWSER_PROFILE;
}

/** The profile the browser a session drives carries: its own record's (a
 *  child carries its root's, copied at registration), else the one registered
 *  on the browser session it resolves to, else its personal agent's (the
 *  session's own binding, or the chat it drives), else the user's own. */
export function resolveBrowserProfile(sessionId: string): BrowserProfile {
  const root = resolveBrowserSessionId(sessionId);
  return getSessionOwner(sessionId)?.browserProfile
    ?? getSessionOwner(root)?.browserProfile
    ?? boundAgentProfile(sessionId)
    ?? boundAgentProfile(root)
    ?? SIGNED_IN_BROWSER_PROFILE;
}

/** Register an execution session under its parent chat/agent lineage. The
 * mapping is flattened now so nested descendants remain bound to the root chat
 * after an intermediate agent run has ended, and so is the root's browser
 * profile: a child that outlives a scheduled job's run (whose record the run
 * clears) keeps browsing on the job's profile, never the user's signed-in one. */
export function registerChildSessionOwner(
  sessionId: string,
  parentSessionId: string | undefined,
  owner: Omit<SessionOwner, "browserSessionId" | "errandRootId"> = {},
): void {
  const inherited = parentSessionId ? resolveBrowserProfile(parentSessionId) : undefined;
  registerSessionOwner(sessionId, {
    ...owner,
    browserSessionId: parentSessionId
      ? resolveBrowserSessionId(parentSessionId)
      : (sessionId || DEFAULT_BROWSER_SESSION_ID),
    browserProfile: owner.browserProfile ?? (inherited && inherited.kind !== "signed-in" ? inherited : undefined),
    ...(parentSessionId && parentSessionId !== sessionId ? { errandRootId: errandRootOf(parentSessionId) ?? parentSessionId } : {}),
  });
}

/** The chat `sessionId` works for, while its run lives; undefined for a
 *  session started by nobody else (a chat, an ad-hoc tool session). */
export function errandRootOf(sessionId: string): string | undefined {
  return getSessionOwner(sessionId)?.errandRootId;
}

/** The sessions working for `chatId` now. */
export const errandsOf = (chatId: string): string[] =>
  [...registry].filter(([, owner]) => owner.errandRootId === chatId).map(([sessionId]) => sessionId);

export function getSessionOwner(sessionId: string): SessionOwner | undefined {
  return registry.get(sessionId || DEFAULT_BROWSER_SESSION_ID);
}

/** Drop a session's owner record. Called when a run ends so a reused session id
 *  can't inherit stale ownership. */
export function clearSessionOwner(sessionId: string): void {
  const key = sessionId || DEFAULT_BROWSER_SESSION_ID;
  registry.delete(key);
  aggregatedTaintCounts.delete(key);
  aggregatedCanarySignatures.delete(key);
}

/**
 * The root browser session an acting session should drive.
 * The registry falls back to the default chat for any session that was
 * never registered (main chat, ad-hoc tool sessions).
 */
/** Canonical owner for browser tabs, caches, locks, views, and downloads. */
export function resolveBrowserSessionId(sessionId: string): string {
  const key = sessionId || DEFAULT_BROWSER_SESSION_ID;
  const registered = getSessionOwner(key)?.browserSessionId;
  if (registered) return registered;
  if (browserContainerRelayActivated()
    && process.env[CONTAINER_BROWSER_ACTING_SESSION] === key) {
    return process.env[CONTAINER_BROWSER_OWNER_SESSION] || key;
  }
  return key;
}

/** Merge an acting child session's security lineage into the chat browser
 * bucket before it can drive that chat's pages. The acting session remains the
 * authority for approvals and tool policy; this aggregate exists solely for
 * page-request egress checks made against the shared browser owner. */
export function aggregateBrowserSessionLineage(sessionId: string): string {
  const actingSessionId = sessionId || DEFAULT_BROWSER_SESSION_ID;
  const browserSessionId = resolveBrowserSessionId(actingSessionId);
  if (actingSessionId === browserSessionId) return browserSessionId;

  const taintCount = getTaintSummary(actingSessionId).count;
  if (taintCount > 0 && aggregatedTaintCounts.get(actingSessionId) !== taintCount) {
    propagateTaint(actingSessionId, browserSessionId);
    aggregatedTaintCounts.set(actingSessionId, taintCount);
  }

  const canaries = getSessionCanaries(actingSessionId);
  const signature = canaries.join("\0");
  if (aggregatedCanarySignatures.get(actingSessionId) !== signature) {
    const merged = [...new Set([...getSessionCanaries(browserSessionId), ...canaries])];
    if (merged.length > 0) registerSessionCanaries(browserSessionId, merged);
    aggregatedCanarySignatures.set(actingSessionId, signature);
  }
  return browserSessionId;
}

/** Test-only: wipe the registry so fixtures don't bleed between cases. */
export function _resetSessionOwnerRegistry(): void {
  jobExists = () => true;
  profilesBeingCleared.clear();
  registry.clear();
  aggregatedTaintCounts.clear();
  aggregatedCanarySignatures.clear();
}
