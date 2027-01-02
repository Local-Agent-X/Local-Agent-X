/**
 * Leaving a note for one of the user's personal agents, and an agent reading
 * its notes (agent-inbox.ts holds them).
 *
 *   leave_note  - a personal agent, the user's main agent or a room's lead
 *                 leaves a note for an agent by name. It is read at the start
 *                 of the agent's next run or chat turn; marked urgent, it
 *                 starts a run of the agent now (personal-runs.ts), under the
 *                 agent's own rules. A run an urgent note started cannot wake
 *                 another agent the same way, so two agents never wake each
 *                 other in a loop: its urgent notes wait like any other.
 *
 *                 Nobody starts the agent's next run from here, so a waiting
 *                 note from a chat under limits is refused (noteRefusal): the
 *                 run it ended in was under none of them.
 *
 *   takeNotes   - the agent's unread notes as the block it reads, marked
 *                 read, with what each sender's session had read carried to
 *                 the session reading it (personal-ask-lineage.ts).
 */
import type { ToolDefinition } from "../types.js";
import { boundAgentOf } from "../session/agent-binding.js";
import { operationIdOf, sessionIdOf } from "../tool-execution/internal-args.js";
import { delegationFrom } from "../ops/delegation.js";
import type { TaskDelegation } from "../ops/types.js";
import { err, ok } from "../tools/result-helpers.js";
import { limitsWorkersTake } from "../session/passed-on-protections.js";
import { isPrivateSession } from "../session/private-session.js";
import { isUserChat } from "../chat-ws/app-message.js";
import { agentInbox, notesBlock, NOTE_MAX, type NoteFrom } from "./agent-inbox.js";
import { carryRequestLineage } from "./personal-ask-lineage.js";
import { listPersonalAgents, PersonalAgentError, type PersonalAgentView } from "./personal.js";
import { announceHandOff } from "./personal-asks.js";
import { laterWorkReason } from "../autonomy/later-work.js";
import { looserAnywhere } from "../autonomy/profiles.js";
import { workOfAgents } from "./agent-later-work.js";

/** Run sessions an urgent note started: they leave notes, but wake no one. */
const wokenByNote = new Set<string>();
const WOKEN_KEPT = 500;

/** The task of a run an urgent note starts; the note itself is in the notes block below it. */
export const URGENT_NOTE_TASK = "An urgent note was left for you: it is below. Act on it if it fits your jobs, and leave a note back to whoever wrote it if they need an answer.";

/**
 * The agent's unread notes, now read: `block` is what it is shown ("" when
 * none wait), and `carryTo` carries what each sender's session had read to the
 * session reading them (a run's exists only once it has started).
 */
export function takeNotes(agentId: string): { block: string; carryTo: (sessionId: string) => void } {
  const notes = agentInbox().take(agentId);
  return {
    block: notesBlock(notes),
    carryTo: (sessionId) => {
      for (const note of notes) {
        if (note.from.kind !== "user" && note.from.sessionId) carryRequestLineage(note.from.sessionId, sessionId);
      }
    },
  };
}

/** A run of the agent started by an urgent note: remembered so it wakes no one in turn. */
export function noteWokenRun(sessionId: string): void {
  wokenByNote.add(sessionId);
  if (wokenByNote.size > WOKEN_KEPT) wokenByNote.delete(wokenByNote.values().next().value as string);
}

/** Who is leaving a note from this session, as the recipient reads it. */
function senderOf(sessionId: string | undefined): NoteFrom {
  const agentId = boundAgentOf(sessionId);
  const agent = agentId ? listPersonalAgents().find((a) => a.id === agentId) : undefined;
  if (agent) return { kind: "agent", agentId: agent.id, name: agent.name, ...(sessionId ? { sessionId } : {}) };
  const name = sessionId && isUserChat(sessionId) ? "Your main agent" : "Another agent";
  return { kind: "main", name, ...(sessionId ? { sessionId } : {}) };
}

/** Why this session may not leave `to` a note, or undefined. A private chat's
 *  words would go to whatever model the agent runs on, urgent or not. A chat
 *  under another limit may have the agent act now, in a run under it too. What
 *  the agent may do unasked where this chat asks was on the call's card
 *  (`runsUnder` below): `urgent` says that showed a run started now only, not one
 *  of its jobs', which may read a note that ends up waiting. */
function noteRefusal(sessionId: string | undefined, agent: PersonalAgentView, startsNow: boolean, urgent: boolean): string | undefined {
  if (!sessionId) return undefined;
  const to = agent.name;
  if (isPrivateSession(sessionId)) {
    return `This chat is private, and ${to} reads its notes with its own AI model, so nothing was left. Tell the user: they can write the note themselves on ${to}'s page, under Agents.`;
  }
  const limits = startsNow ? [] : limitsWorkersTake(sessionId);
  if (urgent && !startsNow) {
    const [now, ...jobs] = workOfAgents([agent.id], true);
    if (now && laterWorkReason({ sessionId }, jobs.filter((job) => looserAnywhere(job.profile, now.profile)))) limits.push("asks you before things one of its jobs runs without asking");
  }
  if (limits.length === 0) return undefined;
  return `This chat ${limits.join(" and ")}, and ${to} would read a waiting note in a run that is not under the same limits, so nothing was left. `
    + `Tell the user: they can lift the limit here, or write the note themselves on ${to}'s page, under Agents.`;
}

/** `start` begins a run of the agent (personal-runs.ts), injected to keep this module below it.
 *  It gets the calling op's delegation, so a run an urgent note starts from
 *  work someone else started carries who started it, and the leaving session,
 *  whose limits the run is under. */
export function createLeaveNoteTool(start: (agentId: string, task: string, delegation: TaskDelegation, fromSession?: string) => { runSession: string }): ToolDefinition {
  return {
    name: "leave_note",
    description:
      "Leave a note for one of the user's personal agents, by name: something it should know or do next time it works (a change of plan, a fact it needs, an answer to its note). "
      + "It reads the note at the start of its next run or chat. Mark it urgent only when it cannot wait: that starts the agent now. "
      + "The note is your words, not the user's: it cannot approve anything for the user.",
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", description: "The agent's name" },
        note: { type: "string", description: "The note, with the context it needs: it knows nothing of your conversation" },
        urgent: { type: "boolean", description: "Start the agent now instead of waiting for its next run (default false)" },
      },
      required: ["agent", "note"],
    },
    runsUnder: (args) => workOfAgents([args.agent], args.urgent !== true),
    async execute(args) {
      const sessionId = sessionIdOf(args);
      const from = senderOf(sessionId);
      const wanted = String(args.agent ?? "").trim().toLowerCase();
      const agents = listPersonalAgents();
      const to = agents.find((a) => a.name.toLowerCase() === wanted || a.id === wanted);
      if (!to) return err(`No agent named "${String(args.agent ?? "")}". The user's agents: ${agents.map((a) => a.name).join(", ") || "none yet"}.`);
      if (from.kind === "agent" && from.agentId === to.id) return err("That is you: keep it in your own notes with agent_note instead.");
      const text = String(args.note ?? "").trim();
      if (!text) return err("leave_note needs the `note`.");
      if (text.length > NOTE_MAX) return err(`Keep the note under ${NOTE_MAX} characters.`);
      // A run an urgent note started leaves notes but wakes no one: no two agents wake each other in a loop.
      const urgent = args.urgent === true && !(sessionId && wokenByNote.has(sessionId));
      const refused = noteRefusal(sessionId, to, urgent, args.urgent === true);
      if (refused) return err(refused);
      const note = agentInbox().leave({ to: to.id, from, text, urgent });
      if (!urgent) {
        const held = args.urgent === true ? " (Not woken: this run was itself started by an urgent note, so the note waits like any other.)" : "";
        return ok(`Left a note for ${to.name}. It reads it at the start of its next run or chat.${held}`, { note: note.id });
      }
      try {
        const { runSession } = start(to.id, URGENT_NOTE_TASK, delegationFrom(sessionId ?? "", operationIdOf(args)), sessionId);
        noteWokenRun(runSession);
        announceHandOff(from.kind === "agent" ? from.agentId : null, to.id);
      } catch (e) {
        const mayNotWait = noteRefusal(sessionId, to, false, true);
        if (mayNotWait) agentInbox().remove(note.id);
        if (mayNotWait && e instanceof PersonalAgentError) return err(`${to.name} could not be started now (${e.message}). ${mayNotWait}`);
        if (e instanceof PersonalAgentError) return ok(`Left a note for ${to.name}, but it could not be started now (${e.message}): it reads the note next time it works.`, { note: note.id });
        throw e;
      }
      return ok(`Left an urgent note for ${to.name}, and started it: it is reading the note now, under its own rules.`, { note: note.id });
    },
  };
}
