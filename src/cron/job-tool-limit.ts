/**
 * A mission's tool limit (CronJob.allowedTools): the only tools its runs may
 * use, by exact name. A line in a prompt ("do not edit any file") is not a
 * control: a small model can ignore it, and a nightly job did, rewriting the
 * user's rules file (2026-12-08). The limit is one: the runner offers a run
 * only those tools (limitJobTools), and the run's session refuses any other by
 * name at dispatch, a tool loaded with tool_search included (session/policy.ts
 * allowed list, set by server/background-jobs/cron-runner.ts).
 *
 * A limit only ever narrows a run, so the agent may set one or shorten one.
 * Adding a tool or removing the limit widens the run, which is the user's call
 * on the Missions page or through the API, like the grants in job-authority.ts.
 */
import type { CronJob } from "./cron-service-types.js";

/** How many tools one limit may name. */
export const MAX_JOB_TOOLS = 100;

const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export type ParsedToolLimit = { tools: string[] } | { clear: true } | { error: string };

/**
 * A limit as given (the API body's `allowedTools`, the mission tools'
 * `allowed_tools`). null or an empty list removes the limit; a list of tool
 * names sets it, each kept once, in the order given.
 */
export function parseAllowedTools(raw: unknown): ParsedToolLimit {
  if (raw === null || (Array.isArray(raw) && raw.length === 0)) return { clear: true };
  if (!Array.isArray(raw)) return { error: "allowedTools must be a list of tool names, or null to remove the limit" };
  const tools: string[] = [];
  for (const v of raw) {
    const name = typeof v === "string" ? v.trim() : "";
    if (!TOOL_NAME.test(name)) return { error: `Not a tool name: ${JSON.stringify(v)}` };
    if (!tools.includes(name)) tools.push(name);
  }
  if (tools.length > MAX_JOB_TOOLS) return { error: `A mission may name at most ${MAX_JOB_TOOLS} tools` };
  return { tools };
}

/** The tools a run of a job with `limit` is offered: all of them without a
 *  limit, else only the ones it names. */
export function limitJobTools<T extends { name: string }>(tools: T[], limit: string[] | undefined): T[] {
  if (!limit?.length) return tools;
  const allowed = new Set(limit);
  return tools.filter((t) => allowed.has(t.name));
}

/** The names in a limit that no offered tool has: a typo, or a tool that is
 *  not on this computer. The run is not offered them either. */
export function unknownLimitTools(tools: Array<{ name: string }>, limit: string[] | undefined): string[] {
  const have = new Set(tools.map((t) => t.name));
  return (limit ?? []).filter((n) => !have.has(n));
}

/**
 * Why the agent may not apply `changes` to `job`'s tool limit, or null when it
 * may. `changes.allowedTools` is the limit as given (parseAllowedTools); one
 * that does not parse is left to the caller to refuse as invalid. A new
 * mission (no `job`) may get any limit.
 */
export function agentToolLimitRefusal(changes: Record<string, unknown>, job: CronJob | null | undefined): string | null {
  if (changes.allowedTools === undefined) return null;
  const current = job?.allowedTools;
  if (!current?.length) return null;
  const next = parseAllowedTools(changes.allowedTools);
  if ("error" in next) return null;
  if ("clear" in next) {
    return `Only the user can remove mission "${job!.name}"'s tool limit (${current.join(", ")}), on the Missions page. You may shorten the list.`;
  }
  const added = next.tools.filter((n) => !current.includes(n));
  if (added.length > 0) {
    return `Only the user can add tools to mission "${job!.name}"'s limit (${added.join(", ")} are not in it now), on the Missions page. You may shorten the list.`;
  }
  return null;
}

/** One line for a mission's limit, for the mission tools' answers. */
export function describeToolLimit(limit: string[] | undefined): string {
  return limit?.length ? `its runs may use only: ${limit.join(", ")}` : "its runs may use every tool a mission is offered";
}
