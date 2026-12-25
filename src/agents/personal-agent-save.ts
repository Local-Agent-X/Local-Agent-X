/**
 * Saving a change to a personal agent, the one way both its settings menu
 * (PATCH /api/personal-agents/<id>) and the main chat's agent_change (after
 * the user's yes) do it: check the schedules, change the record, close a
 * browser whose sign-ins changed, close the drafts it was just set free to
 * make itself, make the scheduled missions match the jobs, and tell the open
 * tabs.
 */
import { AgentTemplateStore } from "../agent-store/index.js";
import { isValidSchedule } from "../cron/cron-parser.js";
import { syncAgentJobSchedules } from "../cron/agent-jobs.js";
import type { CronService } from "../cron/cron-service.js";
import { closeAgentBrowser } from "./personal-browser-admin.js";
import { closeFreedDrafts } from "./freed-drafts.js";
import { announceHooks } from "../broker-transport/hook-bridge.js";
import { PersonalAgentError, isPersonalAgent, personalAgentViewOf, updatePersonalAgent, type PersonalAgentView } from "./personal.js";

/** What the tabs redraw on: the sidebar's Agents section and an open settings menu. */
export const PERSONAL_AGENTS_CHANGED_FRAME = { type: "settings_changed", settings: { personalAgents: true } } as const;

/** What is wrong with a schedule among these jobs, or undefined. */
export function badSchedule(jobs: unknown): string | undefined {
  if (!Array.isArray(jobs)) return undefined;
  for (const job of jobs) {
    const schedule = (job as { schedule?: unknown } | null)?.schedule;
    if (typeof schedule === "string" && schedule.trim() && !isValidSchedule(schedule.trim())) {
      return `"${schedule}" is not a schedule: use a cron expression ("0 8 * * *") or an interval ("30m", "1h")`;
    }
  }
  return undefined;
}

/** The change was built on a state of the agent that is no longer the current
 *  one. `agent` is the current one, for the sender to build it on again. */
export class StalePersonalAgentError extends PersonalAgentError {
  constructor(readonly agent: PersonalAgentView) {
    super(`${agent.name} changed since this was opened, so nothing was saved. Look at it again and redo the change.`, 409);
  }
}

/** Refuse a change built on an older state of the agent than the store holds.
 *  Every block of a patch replaces the whole block, so applying it would undo
 *  what was saved in between. A change that names no version always applies. */
function refuseStaleChange(id: string, baseVersion: unknown, store: AgentTemplateStore): void {
  if (baseVersion === undefined) return;
  if (typeof baseVersion !== "string" || !baseVersion) throw new PersonalAgentError("baseVersion is the version of the agent as it was read", 400);
  const current = store.get(id);
  if (!isPersonalAgent(current)) return; // the update answers 404
  const agent = personalAgentViewOf(current);
  if (agent.version !== baseVersion) throw new StalePersonalAgentError(agent);
}

/** Apply `patch` to the agent and everything that follows from it. Throws
 *  PersonalAgentError for a change the record refuses, before anything is saved. */
export async function savePersonalAgentChange(
  deps: { cron: CronService; broadcast: (frame: unknown) => void; store?: AgentTemplateStore },
  id: string,
  patch: Record<string, unknown>,
): Promise<PersonalAgentView> {
  // A schedule the scheduler cannot read changes nothing.
  const refused = badSchedule(patch.jobs);
  if (refused) throw new PersonalAgentError(refused, 400);
  const store = deps.store ?? AgentTemplateStore.getInstance();
  // Nothing may be awaited between this check and the write, or another change could land between them.
  refuseStaleChange(id, patch.baseVersion, store);
  const agent = updatePersonalAgent(id, patch, store);
  // Whose sign-ins it carries changed: what its chat has open closes, so the
  // next page opens on the right ones.
  if (patch.browser !== undefined || patch.blockedSites !== undefined) await closeAgentBrowser(agent.id);
  await syncAgentJobSchedules(deps.cron, agent.id, agent.jobs.map((job) => ({
    jobId: job.id, name: `${agent.name} · ${job.name}`, purpose: job.purpose,
    ...(job.schedule ? { schedule: job.schedule } : {}), ...(job.paused ? { paused: true } : {}),
  })));
  // Set free for a kind of action: its drafts of that kind stop waiting.
  if (patch.freed !== undefined || patch.jobs !== undefined || patch.inCommand === true) closeFreedDrafts(agent.id);
  // A webhook added, removed or paused: the broker learns the new list.
  announceHooks();
  deps.broadcast(PERSONAL_AGENTS_CHANGED_FRAME);
  return agent;
}
