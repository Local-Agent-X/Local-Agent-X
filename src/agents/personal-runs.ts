/**
 * A personal agent's background runs: a job on its schedule, or the agent
 * asked to do something while nobody is in its chat. Every run goes through
 * the one spawn door (invoke.ts) and is homed in the agent's standing chat:
 * its report lands there and in the inbox, and it browses and reads as that
 * chat's child.
 *
 * The run's session is bound to the agent (session/agent-binding.ts), so the
 * same rules hold as in its chat: only its tools, only its connectors' secrets
 * and hosts, the personal-agent approval rules (draft and wait: nobody is
 * there to ask, so what would ask waits in the inbox), and the stop after
 * reading a planted instruction. A run for one job holds that job's connectors
 * only.
 */
import { AgentTemplateStore } from "../agent-store/index.js";
import { agentBindings } from "../session/agent-binding.js";
import { invokeDefinition, setPersonalRunStarter, type PersonalRunStarter } from "./invoke.js";
import { askedTask, askerOf, noteAsk, type Asker } from "./personal-asks.js";
import { takeNotes } from "./leave-note-tool.js";
import { PersonalAgentError, connectorsFor, freedomsFor, isPersonalAgent, personalAgentOwnTools, type PersonalAgentTemplate } from "./personal.js";
import { personalAgentIdentity } from "./personal-identity.js";
import { browserToolNames } from "./personal-browser.js";
import { helperToolNames } from "./personal-helpers.js";
import { waitingDrafts } from "./freed-drafts.js";
import type { PersonalAgentJob, RunRef } from "./types.js";
import type { TaskDelegation } from "../ops/types.js";

/** The session a run's tools execute under (server/handler-events.ts). */
export const runSessionOf = (runId: string): string => `agent-${runId}`;

/** The tools a run starts with: what the agent started with, its browser, its
 *  own two (notes, asking another agent), and what the connectors it holds for
 *  this run carry. */
export function personalRunTools(template: PersonalAgentTemplate, jobId?: string): string[] {
  const carried = connectorsFor(template.personal, jobId).flatMap((connector) => connector.toolNames());
  return [...new Set([...template.allowedTools, ...browserToolNames(), ...personalAgentOwnTools(), ...helperToolNames(template.personal.helpers), ...carried])];
}

/** What each freed kind of action is, as the run is told it. */
const FREED_WORDS: Record<string, string> = {
  "workspace-write": "write and edit files",
  shell: "run commands",
  "external-comms": "send messages",
  "network-write": "change things in connected services",
  publish: "publish",
  destructive: "delete",
};

/** What became of an earlier run's drafts once the user freed the agent: the
 *  ones that waited for nothing else were closed (freed-drafts.ts), and any
 *  other is among waitingLines. */
const CLOSED_DRAFTS = "An earlier run's change that was waiting only for that was closed and never happened: if the work still needs it, make it again now.";

/** The drafts earlier runs left that the user has not answered. */
function waitingLines(agentId: string): string[] {
  const waiting = waitingDrafts(agentId);
  if (waiting.length === 0) return [];
  const calls = waiting.map(({ tool, count }) => `${tool} (${count})`).join(", ");
  return [`Still waiting in the user's inbox from earlier runs, by tool: ${calls}. Those calls have not happened and are the user's to answer: do not make any of them again. Whatever else you need those tools for, do as usual.`];
}

/** What this run does without asking, and what that means for its old drafts. */
function freedLines(template: PersonalAgentTemplate, job?: PersonalAgentJob): string[] {
  if (template.personal.inCommand) {
    return ["The user has put you in command: write, edit, run commands, send and change things yourself, without asking. Only paying waits for their approval. " + CLOSED_DRAFTS];
  }
  const doing = freedomsFor(template.personal, job?.id).risks.map((risk) => FREED_WORDS[risk]).filter(Boolean);
  if (doing.length === 0) return [];
  return [`The user has set you free to ${doing.join(", ")} without asking: do those yourself. ${CLOSED_DRAFTS}`];
}

/** What a background run is told: who it is, what this run is for, and how to
 *  work with nobody watching. */
export function personalRunPrompt(template: PersonalAgentTemplate, job?: PersonalAgentJob): string {
  return [
    personalAgentIdentity(template),
    "## This run",
    job
      ? `You are running your "${job.name}" job on your own: ${job.purpose}`
      : "You were asked to do the task below on your own.",
    "Nobody is watching this run, and you cannot ask the user anything during it. Read, check and prepare everything you can.",
    ...freedLines(template, job),
    ...waitingLines(template.id),
    "Anything else that writes, sends, posts, pays, deletes or changes something waits for the user's approval: make the call once, complete and ready to go, and it is put in their inbox as a draft. A call held that way has not happened. Do not retry it, do not look for another way to do it, and carry on with the rest.",
    "Finish with a short report for the user: what you found, what you did, and each thing that is waiting for their approval.",
  ].join("\n\n");
}

export interface PersonalRunRequest {
  agentId: string;
  /** The job the run is for; absent for a one-off task. */
  jobId?: string;
  /** What to do; a job's run defaults to the job itself. */
  task?: string;
  /** True when the app composed `task` (a schedule firing), false when a person typed it. */
  appAuthored: boolean;
  /** Another agent asked for this run (personal-asks.ts): `task` is its
   *  request, framed as its words, and it hears the answer. */
  askedBy?: Asker;
  /** The asking call's delegation (ops/delegation.ts delegationFrom), so the
   *  run carries who started the asker's work. A task the app or another
   *  agent wrote keeps only that of it (agent-runner/run.ts). Absent for the
   *  owner's own runs: a schedule firing, a job's trigger, Run now. */
  delegation?: TaskDelegation;
}

/**
 * Start a background run of a personal agent. Throws PersonalAgentError when
 * the agent or job does not exist, the job is paused, or the agent has lost
 * its chat (a run has nowhere to report).
 */
export function startPersonalAgentRun(request: PersonalRunRequest, store = AgentTemplateStore.getInstance()): RunRef {
  const template = store.get(request.agentId);
  if (!isPersonalAgent(template)) throw new PersonalAgentError("No such agent", 404);
  const job = request.jobId ? template.personal.jobs.find((candidate) => candidate.id === request.jobId) : undefined;
  if (request.jobId && !job) throw new PersonalAgentError("No such job", 404);
  const chatId = agentBindings().chatOf(template.id);
  if (!chatId) throw new PersonalAgentError(`${template.name} has no chat to report to`, 409);
  const asked = request.task?.trim() ?? "";
  const task = request.askedBy && asked ? askedTask(request.askedBy, asked) : asked || (job ? `Run your "${job.name}" job now: ${job.purpose}` : "");
  if (!task) throw new PersonalAgentError("a run needs a task or a job", 400);
  // The notes left for it since it last worked come with the task (agent-inbox.ts).
  const notes = takeNotes(template.id);

  const ref = invokeDefinition(
    {
      id: template.id,
      name: template.name,
      role: template.role,
      description: template.description,
      ...(template.icon ? { icon: template.icon } : {}),
      ...(template.defaultModel ? { defaultModel: template.defaultModel } : {}),
      systemPrompt: personalRunPrompt(template, job),
      allowedTools: personalRunTools(template, job?.id),
    },
    notes.block ? `${task}\n\n${notes.block}` : task,
    // A request from another agent is never mined for the user's constraints.
    {
      parentSessionId: chatId, nameOverride: job ? `${template.name} · ${job.name}` : template.name, harnessAuthoredTask: request.appAuthored || !!request.askedBy,
      ...(request.delegation ? { delegation: request.delegation } : {}),
    },
  );
  // Before the run's first model call, so before any tool of it is resolved
  // or called: invokeDefinition returns as soon as the run is under way.
  agentBindings().setRun(runSessionOf(ref.runId), template.id, job?.id);
  notes.carryTo(runSessionOf(ref.runId));
  if (request.askedBy) noteAsk(ref.runId, runSessionOf(ref.runId), chatId, template.id, template.name, request.askedBy, asked);
  return ref;
}

/** A run an urgent note starts (leave-note-tool.ts): the note comes with its
 *  task, and the leaving call's delegation when an agent left it (none when
 *  the owner left it from the agent's page). */
export function startForNote(agentId: string, task: string, delegation?: TaskDelegation): { runSession: string } {
  return { runSession: runSessionOf(startPersonalAgentRun({ agentId, task, appAuthored: true, ...(delegation ? { delegation } : {}) }).runId) };
}

// Every other way to run a personal agent comes through the spawn door
// (invoke.ts invokeAgent: agent_spawn, wake-ups, escalations): it runs as
// itself, asked by whoever called, and carries who started the caller's work.
export const startAskedPersonalRun: PersonalRunStarter = (agentId, task, opts) => startPersonalAgentRun({
  agentId,
  task,
  appAuthored: false,
  askedBy: askerOf(opts.parentSessionId ?? (opts.parentAgentId ? `agent-${opts.parentAgentId}` : undefined)),
  ...(opts.delegation ? { delegation: opts.delegation } : {}),
});
setPersonalRunStarter(startAskedPersonalRun);
