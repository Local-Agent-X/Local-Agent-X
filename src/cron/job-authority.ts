/**
 * A mission's own autonomy profile (CronJob.profile), its use of the user's
 * signed-in browser (CronJob.useSignedInBrowser) and its key plan
 * (CronJob.secretPlan, job-secret-plan.ts) are authority the user grants:
 * under the first the unattended run takes actions the global profile would
 * stop to ask about, with the second it browses as the user, logged in, and
 * with the third it sends the saved keys the user named, each to its site,
 * without waiting in the inbox. A grant covers what the mission does, so it
 * stands only while that stays what the user saw: the prompt it runs and the
 * model that runs it. A change to either, or to a grant itself, comes from the
 * user (agentMissionRefusal refuses it from the agent; the chat tool adds a
 * key only on the user's yes to a card, cron/secret-plan-card.ts). A grant
 * belongs to the computer it was made on: a mission arriving from the sync repo
 * runs with the grants this computer gave the same mission, if any, never with
 * the ones the repo carries (sync/pull-files/pull-misc.ts).
 */
import type { Role } from "../rbac.js";
import type { CronJob } from "./cron-service-types.js";
import { samePlan } from "./job-secret-plan.js";
import { agentToolLimitRefusal } from "./job-tool-limit.js";

/** The fields that decide what a mission does when it runs. */
export const MISSION_CONTENT_FIELDS = ["prompt", "provider", "model"] as const;

/** The fields only the user may set: each widens what an unattended run may
 *  do. `agent` makes the job run as an agent, with that agent's tools and
 *  connectors: the user sets it by scheduling an agent's job in the agent's
 *  settings, or a teammate's heartbeat on the Agents page (agent-jobs.ts). */
export const MISSION_GRANT_FIELDS = ["profile", "useSignedInBrowser", "secretPlan", "agent"] as const;

/** The grants a mission holds, as the fields set on it. */
export type MissionGrants = Pick<CronJob, (typeof MISSION_GRANT_FIELDS)[number]>;

/** Whether applying `changes` to `job` would change what it does when it runs. */
export function changesMissionContent(job: CronJob, changes: Record<string, unknown>): boolean {
  return MISSION_CONTENT_FIELDS.some((f) => f in changes && changes[f] !== job[f]);
}

function heldGrants(job: CronJob): string[] {
  const held: string[] = [];
  if (job.profile) held.push(`its own autonomy profile ("${job.profile}")`);
  if (job.useSignedInBrowser) held.push("your signed-in browser");
  if (job.secretPlan?.length) held.push(`saved keys you named for it (${job.secretPlan.map((p) => p.name).join(", ")})`);
  return held;
}

/**
 * Why the agent may not apply `changes` to `job`, or null when it may. `job`
 * is the mission the changes land on: none for a new mission, and for a create
 * under a name already in use, that mission, whose prompt and schedule the
 * create rewrites (CronService.create). Everything else the agent may change.
 */
export function agentMissionRefusal(changes: Record<string, unknown>, job: CronJob | null | undefined): string | null {
  if (changes.profile !== undefined) {
    return "Only the user can give a mission its own autonomy profile, on the Missions page. Without one, the mission runs under the user's own profile.";
  }
  if (changes.useSignedInBrowser !== undefined) {
    return "Only the user can let a mission browse with their signed-in browser, on the Missions page. Without that, the mission browses on its own profile, with no saved logins.";
  }
  if (changes.agent !== undefined) {
    return "Only the user can make a mission run as one of their agents: they schedule an agent's job in that agent's settings.";
  }
  if (job?.agent) {
    return `Mission "${job.name}" is an agent's own scheduled job. Only the user changes it, in that agent's settings.`;
  }
  if (changes.secretPlan !== undefined) {
    return "Only the user can choose the saved keys a mission may send, on the Missions page (\"Keys this job may use\"). Without that, each first send of a key to a site waits in their inbox.";
  }
  const held = job ? heldGrants(job) : [];
  if (job && held.length > 0 && changesMissionContent(job, changes)) {
    return `Mission "${job.name}" runs with ${held.join(" and ")}, which the user granted for what it does now. Only the user can change its prompt or model, on the Missions page.`;
  }
  return agentToolLimitRefusal(changes, job);
}

/**
 * Why `role` may not change or run missions at all, or null when it may. A run
 * has every tool its job has, sending and the browser included, so a role held
 * to fewer (rbac.ts: "user" sends nothing, "readonly" changes nothing) would
 * reach them by making, switching on or starting a job. The desktop page and
 * the paired phone both call as the operator; the agent is held to the rules
 * of each call below.
 */
export function missionRoleRefusal(role: Role): string | null {
  return role === "operator" || role === "agent" ? null : "Only the operator changes, switches or runs missions.";
}

/** Why the agent may not start `job` now, or null when it may. An agent's own
 *  job runs as that agent, with its tools and connectors, so starting it is the
 *  user's, as changing it is (agentMissionRefusal). */
export function agentRunRefusal(job: CronJob): string | null {
  return job.agent ? `Mission "${job.name}" is an agent's own scheduled job. Only the user runs it now, on that agent's page or the Missions page.` : null;
}

/** Why the agent may not switch `job` itself, or null when it may. It may pause
 *  any. On again, an agent's own job would also start from its triggers, which
 *  the user or the app stopped with it: agent_change asks the user for that. */
export function agentToggleRefusal(job: CronJob | null | undefined): string | null {
  return job?.agent?.jobId !== undefined && !job.enabled
    ? `Mission "${job.name}" is an agent's own scheduled job. To resume it, call agent_change with agent: "${job.agent.agentId}" and resume_jobs: ["${job.agent.jobId}"], which asks the user; or they resume it in that agent's settings.`
    : null;
}

/**
 * The grants `incoming` may run with on this computer: the ones this
 * computer's own copy of the mission was given, while the mission still does
 * the same thing. The incoming copy's own grants never count.
 */
export function locallyGrantedAuthority(incoming: CronJob, local: CronJob | undefined): MissionGrants {
  if (!local || MISSION_CONTENT_FIELDS.some((f) => local[f] !== incoming[f])) return {};
  return {
    ...(local.profile ? { profile: local.profile } : {}),
    ...(local.useSignedInBrowser ? { useSignedInBrowser: true } : {}),
    ...(local.secretPlan?.length ? { secretPlan: local.secretPlan } : {}),
    ...(local.agent ? { agent: local.agent } : {}),
  };
}

/** Whether `incoming` carries a grant other than the ones this computer gave
 *  (`granted`, from locallyGrantedAuthority): what a sync pull drops. */
export function carriesForeignGrant(incoming: CronJob, granted: MissionGrants): boolean {
  if (incoming.profile !== undefined && incoming.profile !== granted.profile) return true;
  if (incoming.useSignedInBrowser !== undefined && incoming.useSignedInBrowser !== granted.useSignedInBrowser) return true;
  if (incoming.agent !== undefined && JSON.stringify(incoming.agent) !== JSON.stringify(granted.agent)) return true;
  return incoming.secretPlan !== undefined && !samePlan(incoming.secretPlan, granted.secretPlan);
}
