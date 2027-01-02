/**
 * Work a chat starts that runs later or by itself, not as that chat's: a scheduled
 * job, a build, autopilot, a run of a personal agent. It goes by the app's setting,
 * a setting of its own or the agent's permissions, never by the chat's
 * (chat-profile.ts). Where those let run anything the chat's holds back, the call
 * that starts it asks the user, in these words (tool-execution/later-work-gate.ts;
 * agent_new and agent_change say them on the card they always show).
 *
 * Nothing here changes how a job or an agent runs, and what a job or a personal
 * agent starts itself is not asked about here: theirs are not a chat's.
 */
import { boundAgentOf } from "../session/agent-binding.js";
import type { WorkRef } from "./agent-in-command.js";
import { appProfile, runsUnder } from "./chat-profile.js";
import { sessionProfilePin } from "./profile-store.js";
import { looserAnywhere, type Profile } from "./profiles.js";

/** What the work runs under, and whose setting that is. */
export type LaterWork = { profile: Profile } & ({ of: "app" | "job" | "build" | "own server" } | { of: "agent"; name: string });

/** The app's setting decides it. */
export const underAppSetting = (of: "app" | "build" | "own server" = "app"): LaterWork => ({ of, profile: appProfile() });

function words(work: LaterWork, chats: string): string {
  const { profile: { name } } = work;
  switch (work.of) {
    case "app": return `This will run later under your desktop setting, ${name}, not this chat's ${chats}.`;
    case "job": return `This will run later under the job's own setting, ${name}, not this chat's ${chats}.`;
    case "own server": return `Anything this starts in the app runs under your desktop setting, ${name}, not this chat's ${chats}.`;
    case "build": return `This build runs on by itself and does not stop to ask you, though this chat is on ${chats}.`;
    case "agent": return `${work.name} works under its own permissions, which hold back less than this chat's ${chats}.`;
  }
}

/** Why the user is asked before this work is started from there: `reason` for the card,
 *  `about` what it stood for when they said yes. Undefined when it runs no looser. */
export function laterWorkReason(ref: WorkRef, works: readonly LaterWork[]): { reason: string; about: string } | undefined {
  const { sessionId } = ref;
  if (!sessionId || boundAgentOf(sessionId) !== undefined || sessionProfilePin(sessionId)?.jobId) return undefined;
  const chats = runsUnder({ ...ref, sessionId });
  const looser = works.filter((work) => looserAnywhere(work.profile, chats));
  if (looser.length === 0) return undefined;
  return { reason: [...new Set(looser.map((work) => words(work, chats.name)))].join(" "), about: [...new Set(looser.map((work) => `${work.of}: ${work.profile.name}`))].join(", ") };
}
