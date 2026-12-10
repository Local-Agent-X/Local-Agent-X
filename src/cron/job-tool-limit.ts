/**
 * A mission's tool limit (CronJob.allowedTools): the only tools its runs may
 * use. A line in the prompt ("do not write any file") is not a control: on
 * 2026-12-08 a nightly mail job told exactly that rewrote the user's rules file
 * from scratch and dropped a section of it. The limit is held by the app twice:
 * the runner offers only these tools, and the session policy refuses any other
 * call, by name or after tool_search (session/policy.ts), so a model that
 * ignores its prompt still can't reach a tool it was not given.
 *
 * A limit only narrows what a run may do, so an agent may set one or shorten
 * it. Lengthening it, or clearing it back to every tool, widens the run: that
 * is the user's, on the Missions page.
 */
import type { CronJob } from "./cron-service-types.js";

/** The tool names a job's runs are limited to, or undefined when it has no limit. */
export function jobToolLimit(job: Pick<CronJob, "allowedTools"> | null | undefined): ReadonlySet<string> | undefined {
  const names = (job?.allowedTools ?? []).map((n) => n.trim()).filter(Boolean);
  return names.length > 0 ? new Set(names) : undefined;
}

/** The tools a run of `job` is offered: all of `tools` without a limit, else only the limit's. */
export function limitJobTools<T extends { name: string }>(tools: readonly T[], job: Pick<CronJob, "allowedTools"> | null | undefined): T[] {
  const limit = jobToolLimit(job);
  return limit ? tools.filter((t) => limit.has(t.name)) : [...tools];
}

/** Check a tool limit from a request body and put it in stored form (trimmed,
 *  no blanks or repeats); an empty list means no limit. Why it is not valid, or null. */
export function parseAllowedTools(value: unknown): { tools: string[] | undefined } | { error: string } {
  if (value === undefined || value === null) return { tools: undefined };
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return { error: "allowedTools must be a list of tool names" };
  const tools = [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))];
  return { tools: tools.length > 0 ? tools : undefined };
}

/**
 * Why the agent may not apply this tool limit to `job`, or null when it may:
 * a new limit, or one that keeps only tools the job already had, narrows the
 * run; adding a tool, or clearing the limit, widens it.
 */
export function allowedToolsRefusal(next: readonly string[] | undefined, job: Pick<CronJob, "name" | "allowedTools"> | null | undefined): string | null {
  const current = jobToolLimit(job);
  if (!current) return null; // no limit yet: any limit narrows the run
  const name = job?.name ? `Mission "${job.name}"` : "This mission";
  if (!next || next.length === 0) {
    return `${name} is limited to ${[...current].join(", ")}. Only the user can remove that limit, on the Missions page.`;
  }
  const added = next.filter((t) => !current.has(t));
  if (added.length > 0) {
    return `${name} is limited to ${[...current].join(", ")}. Only the user can add ${added.join(", ")} to it, on the Missions page.`;
  }
  return null;
}
