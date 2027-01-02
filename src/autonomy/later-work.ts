/**
 * Work a chat starts that runs later or by itself, not as that chat's: a scheduled
 * job, a build, autopilot, a run of a personal agent. It goes by the app's setting,
 * a setting of its own or the agent's permissions, never by the chat's
 * (chat-profile.ts). Where the chat has a choice and those let run anything it holds
 * back, the call that starts it asks the user, in these words (tool-execution/later-work-gate.ts;
 * agent_new and agent_change say them on the card they always show).
 *
 * Nothing here changes how a job or an agent runs. What a chat with no choice, a job
 * or a personal agent starts is not asked about here: no chat's choice bears on it.
 */
import type { WorkRef } from "./agent-in-command.js";
import { appProfile, chatProfileFor } from "./chat-profile.js";
import { getProfile, looserAnywhere, type Profile } from "./profiles.js";

/** What the work runs under, and whose setting that is. `does`: for work that is there
 *  already, which the call's arguments don't say: what it will do, in words (`says`), and
 *  all that decides it (`is`), so that a yes to one is no yes to another. */
export type LaterWork = { profile: Profile; does?: { says: string; is: string } }
  & ({ of: "app" | "job" | "build" | "own server" | "program" } | { of: "agent"; name: string });

/** The app's setting decides it. */
export const underAppSetting = (of: "app" | "build" | "own server" | "program" = "app"): LaterWork => ({ of, profile: appProfile() });

function words(work: LaterWork, chats: string): string {
  const { profile: { name } } = work;
  switch (work.of) {
    case "app": return `This will run later under your desktop setting, ${name}, not this chat's ${chats}.`;
    case "job": return `This will run later under the job's own setting, ${name}, not this chat's ${chats}.`;
    case "own server": return `Anything this starts in the app runs under your desktop setting, ${name}, not this chat's ${chats}.`;
    case "program": return "This program keeps running after this chat's turn ends.";
    case "build": return `This build runs on by itself and does not stop to ask you, though this chat is on ${chats}.`;
    case "agent": return `${work.name} works under its own permissions, which hold back less than this chat's ${chats}.`;
  }
}

/** Why the user is asked before this work is started from there: `reason` for the card,
 *  `about` what it stood for when they said yes. Undefined when it runs no looser. */
export function laterWorkReason(ref: WorkRef, works: readonly LaterWork[]): { reason: string; about: string } | undefined {
  const chosen = chatProfileFor(ref);
  if (!chosen) return undefined;
  const chats = getProfile(chosen);
  const looser = works.filter((work) => looserAnywhere(work.profile, chats));
  if (looser.length === 0) return undefined;
  const once = (said: string[]): string[] => [...new Set(said)];
  return {
    reason: once(looser.flatMap((work) => [words(work, chats.name), ...(work.does ? [work.does.says] : [])])).join(" "),
    about: once(looser.map((work) => `${work.of}: ${work.profile.name}${work.does ? ` ${work.does.is}` : ""}`)).join(", "),
  };
}
