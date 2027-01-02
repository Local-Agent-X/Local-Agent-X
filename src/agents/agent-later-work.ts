/**
 * What a run of one of the user's personal agents goes by: what the user set that
 * agent free for, whoever asks it for the work. For the tools that hand one work
 * from a chat (ToolDefinition.runsUnder) and the cards that make or change one.
 */
import { AgentTemplateStore } from "../agent-store/index.js";
import { agentsProfile } from "../autonomy/chat-profile.js";
import type { LaterWork } from "../autonomy/later-work.js";
import { freedomsFor, isPersonalAgent, type PersonalAgentTemplate } from "./personal.js";

/** `anyJob`: the work may be done in a run of any of its jobs, with that job's freedoms too. */
export function agentsWork(agent: PersonalAgentTemplate, anyJob = false): LaterWork[] {
  const runs = [undefined, ...(anyJob ? agent.personal.jobs.map((job) => job.id) : [])];
  return runs.map((jobId) => ({ of: "agent", name: agent.name, profile: agentsProfile(freedomsFor(agent.personal, jobId)) }));
}

/** The same for each of these that is a personal agent, by id or name. Any other agent
 *  works for the chat that asks it, under what that chat runs under. */
export function workOfAgents(refs: readonly unknown[], anyJob = false): LaterWork[] {
  const wanted = new Set(refs.map((ref) => String(ref ?? "").trim().toLowerCase()));
  return AgentTemplateStore.getInstance().list().filter(isPersonalAgent)
    .filter((agent) => wanted.has(agent.id.toLowerCase()) || wanted.has(agent.name.toLowerCase()))
    .flatMap((agent) => agentsWork(agent, anyJob));
}
