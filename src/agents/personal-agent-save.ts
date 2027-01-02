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
import { agentJobMissions, syncAgentJobSchedules } from "../cron/agent-jobs.js";
import type { CronService } from "../cron/cron-service.js";
import { closeAgentBrowser } from "./personal-browser-admin.js";
import { closeFreedDrafts } from "./freed-drafts.js";
import { announceHooks } from "../broker-transport/hook-bridge.js";
import { phoneChange } from "./phone-changes.js";
import type { PersonalAgentChange } from "./types.js";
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

/** The phone's change touches a part of the agent that is set on the desktop
 *  (phone-changes.ts). Nothing was saved. */
export class DesktopOnlyChangeError extends PersonalAgentError {
  readonly code = "desktop_only";
  constructor(message: string) { super(message, 403); }
}

/** The phone's change as it may be applied; throws when it may not. */
function checkedPhoneChange(id: string, patch: PersonalAgentChange, store: AgentTemplateStore): PersonalAgentChange {
  const current = store.get(id);
  if (!isPersonalAgent(current)) return patch; // the update answers 404
  const checked = phoneChange(personalAgentViewOf(current), patch);
  if ("refused" in checked) throw new DesktopOnlyChangeError(checked.refused);
  return checked.patch;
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

/** Apply the change `sent` to the agent and everything that follows from it. Throws
 *  PersonalAgentError for a change the record refuses, before anything is saved. */
export async function savePersonalAgentChange(
  deps: {
    cron: CronService;
    broadcast: (frame: unknown) => void;
    store?: AgentTemplateStore;
    /** The paired phone sent the change: the agent's desktop-only parts stay as
     *  they are (phone-changes.ts). Required, so every caller says which it is. */
    fromPhone: boolean;
  },
  id: string,
  sent: PersonalAgentChange,
): Promise<PersonalAgentView> {
  // A schedule the scheduler cannot read changes nothing.
  const refused = badSchedule(sent.jobs);
  if (refused) throw new PersonalAgentError(refused, 400);
  const store = deps.store ?? AgentTemplateStore.getInstance();
  // Nothing may be awaited between this check and the write, or another change could land between them.
  refuseStaleChange(id, sent.baseVersion, store);
  // Before the update reads any of it: checking a helper looks at its script and at the vault.
  const patch = deps.fromPhone ? checkedPhoneChange(id, sent, store) : sent;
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

/**
 * A job's schedule was paused or resumed where the agent's record is not what
 * was changed (cron-service.ts tellAgent: failures, the Missions page): the
 * record says the same, so the agent's page shows it and a later change to the
 * agent does not undo it. All of the job waits while paused, its triggers
 * included. The schedule is as it should be already, so nothing is scheduled
 * again.
 */
export function setAgentJobPaused(
  { agentId, jobId, paused }: { agentId: string; jobId: string; paused: boolean },
  broadcast: (frame: typeof PERSONAL_AGENTS_CHANGED_FRAME) => unknown,
  store = AgentTemplateStore.getInstance(),
): void {
  const agent = store.get(agentId);
  if (!isPersonalAgent(agent) || !agent.personal.jobs.some((job) => job.id === jobId && (job.paused === true) !== paused)) return;
  updatePersonalAgent(agentId, { jobs: agent.personal.jobs.map((job) => (job.id === jobId ? { ...job, paused } : job)) }, store);
  announceHooks();
  broadcast(PERSONAL_AGENTS_CHANGED_FRAME);
}

/**
 * Make an agent's record and its jobs' schedules agree on what is paused, where
 * only one of them says so: paused. Failures, and the Missions page, used to pause
 * the schedule alone, and the next change saved to the agent turned it on again.
 */
export function agreeOnPausedJobs(
  cron: CronService,
  agentId: string,
  broadcast: (frame: typeof PERSONAL_AGENTS_CHANGED_FRAME) => unknown,
  store = AgentTemplateStore.getInstance(),
): void {
  const agent = store.get(agentId);
  if (!isPersonalAgent(agent)) return;
  const paused = new Set(agent.personal.jobs.filter((job) => job.paused).map((job) => job.id));
  for (const mission of agentJobMissions(cron, agentId)) {
    const jobId = mission.agent!.jobId!;
    if (!mission.enabled) setAgentJobPaused({ agentId, jobId, paused: true }, broadcast, store);
    else if (paused.has(jobId)) cron.update(mission.id, { enabled: false });
  }
}
