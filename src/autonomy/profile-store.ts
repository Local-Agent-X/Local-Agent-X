/**
 * Profile store — persists the currently-active autonomy profile name to
 * ~/.lax/autonomy-profile.json. Fresh installs default to "Power".
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { randomBytes } from "node:crypto";

import {
  DEFAULT_PROFILE,
  isProfileName,
  type ProfileName,
} from "./profiles.js";
import { createCallScope } from "../session/call-scope.js";
import { declareProcessLocalState } from "../session/process-local-state.js";

const storeFile = (): string => join(getLaxDir(), "autonomy-profile.json");

export const AGENT_IN_COMMAND = "Agent in Command";
export type SettingsProfileName = ProfileName | typeof AGENT_IN_COMMAND;
interface StoredState {
  profile: SettingsProfileName;
  acceptedAgentInCommand?: true;
  fallbackProfile?: ProfileName;
}

function ensureDir(): void {
  if (!existsSync(getLaxDir())) mkdirSync(getLaxDir(), { recursive: true });
}

function atomicWrite(path: string, data: string): void {
  const tmp = path + ".tmp." + randomBytes(4).toString("hex");
  try {
    writeFileSync(tmp, data, "utf-8");
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

function loadStoredProfile(): StoredState {
  if (!existsSync(storeFile())) return { profile: DEFAULT_PROFILE };
  try {
    const raw = readFileSync(storeFile(), "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && "profile" in parsed) {
      const { profile: v, acceptedAgentInCommand, fallbackProfile } = parsed as Partial<StoredState>;
      if (v === AGENT_IN_COMMAND && acceptedAgentInCommand === true && isProfileName(fallbackProfile)) {
        return { profile: v, acceptedAgentInCommand, fallbackProfile };
      }
      if (isProfileName(v)) return { profile: v };
    }
  } catch {
    // Corrupt or unreadable — fall through to default. A broken store
    // shouldn't lock the user out of the agent.
  }
  return { profile: DEFAULT_PROFILE };
}

export function loadProfileName(): SettingsProfileName {
  return loadStoredProfile().profile;
}

export function loadAutonomyRulesProfile(): ProfileName {
  const state = loadStoredProfile();
  return state.profile === AGENT_IN_COMMAND ? state.fallbackProfile ?? DEFAULT_PROFILE : state.profile;
}

export function saveProfileName(name: SettingsProfileName, acceptedAgentInCommand = false): void {
  if (name === AGENT_IN_COMMAND && !acceptedAgentInCommand) throw new Error("Agent in Command requires explicit consent.");
  ensureDir();
  const state: StoredState = name === AGENT_IN_COMMAND
    ? { profile: name, acceptedAgentInCommand: true, fallbackProfile: loadAutonomyRulesProfile() }
    : { profile: name };
  atomicWrite(storeFile(), JSON.stringify(state, null, 2));
  saves++;
}

let saves = 0;
/** How often the profile was saved here: a copy kept from before the last save
 *  is out of date (approval-decision.ts). */
export const profileSaves = (): number => saves;

/** Where the chosen profile is saved, under the data dir in force now. */
export const profileStorePath = storeFile;

// ── Per-session profile overrides ───────────────────────────
// Unattended runs (a cron job marked Autonomous, say) need a profile that
// differs from the global one without rewriting the persisted setting. The
// override is keyed by sessionId and lives in memory only — set when the run
// starts, cleared when it ends. Resolution: a session override wins over the
// persisted global profile (see getToolDecision).
const sessionProfiles = new Map<string, ProfilePin>();

/** A session's own profile, and the job whose setting it is. */
export interface ProfilePin { profile: ProfileName; jobId?: string }
declareProcessLocalState("autonomy profile", (sessionId) => sessionProfiles.has(sessionId));

export function setSessionProfile(sessionId: string, name: ProfileName, jobId?: string): void {
  sessionProfiles.set(sessionId, { profile: name, ...(jobId ? { jobId } : {}) });
}

// A call the user approved from the inbox runs under a profile of its own.
const callPins = createCallScope<ProfilePin | undefined>();

/** The one lookup: the call's own profile inside withCallProfile, else the
 *  session's. */
export function sessionProfilePin(sessionId: string): ProfilePin | undefined {
  const call = callPins.of(sessionId);
  return call ? call.value : sessionProfiles.get(sessionId);
}

/** Run one call of `sessionId` under `pin` (undefined: the user's general
 *  profile), whatever the session's own is set to or cleared from meanwhile. */
export const withCallProfile = callPins.run;

export function clearSessionProfile(sessionId: string): void {
  sessionProfiles.delete(sessionId);
}

export function getSessionProfile(sessionId: string): ProfileName | undefined {
  return sessionProfilePin(sessionId)?.profile;
}

/** Copy a parent session's profile override onto a child session, if the
 *  parent has one. Used when spawning a sub-agent so it runs under the same
 *  contract as its (e.g. cron-pinned-to-Autonomous) parent instead of falling
 *  back to the global profile. Captured at spawn time because the spawned run
 *  starts asynchronously — by the time it reads its profile, the parent run
 *  may have already torn its override down. Returns the inherited profile, or
 *  undefined when there was nothing to inherit. */
export function inheritSessionProfile(
  parentSessionId: string | undefined,
  childSessionId: string,
): ProfileName | undefined {
  if (!parentSessionId) return undefined;
  const parent = sessionProfilePin(parentSessionId);
  if (parent) sessionProfiles.set(childSessionId, parent);
  return parent?.profile;
}
