/**
 * Another app's scheduled jobs as missions the scheduler can run. A job that
 * has no honest equivalent here (it runs a script, its schedule is a form the
 * scheduler does not have, its one-time date has passed) is reported with the
 * reason instead of being approximated.
 */
import { isValidSchedule, isValidTimeZone } from "../cron/cron-parser.js";
import type { ForeignJob, Skipped } from "./types.js";

type Raw = Record<string, unknown>;

/** The scheduler's own cap on a mission prompt (CronService.create). */
const MAX_PROMPT_CHARS = 5000;

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const obj = (v: unknown): Raw => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {});

/** A one-time job as a date schedule in this computer's local time, or the reason it cannot run. */
function onceAt(when: unknown): { schedule: string } | { reason: string } {
  const ms = typeof when === "number" ? when : Date.parse(str(when));
  if (!Number.isFinite(ms)) return { reason: "its one-time date could not be read" };
  if (ms <= Date.now()) return { reason: "it was a one-time job and its time has passed" };
  const d = new Date(ms);
  return { schedule: `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *` };
}

/** A repeat interval in the largest whole unit the scheduler takes. */
function everyMs(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 1000) return null;
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.ceil(ms / 1000)}s`;
}

function finish(name: string, schedule: string, prompt: string, extra: Pick<ForeignJob, "tz" | "once">): ForeignJob | Skipped {
  if (!prompt) return { what: name, reason: "it has no prompt to run" };
  if (prompt.length > MAX_PROMPT_CHARS) return { what: name, reason: `its prompt is ${prompt.length} characters; missions take up to ${MAX_PROMPT_CHARS}` };
  if (!isValidSchedule(schedule)) return { what: name, reason: `its schedule "${schedule}" is not one Agent X can run` };
  return { name, schedule, prompt, ...extra };
}

/** One entry of Hermes Agent's `cron/jobs.json`. */
export function hermesJob(raw: unknown): ForeignJob | Skipped {
  const job = obj(raw);
  const name = str(job.name) || str(job.id) || "unnamed job";
  if (job.no_agent === true || str(job.script)) return { what: name, reason: "it runs a script, not a prompt" };
  const skills = Array.isArray(job.skills) ? job.skills.filter((s): s is string => typeof s === "string" && !!s.trim()) : [];
  const prompt = [str(job.prompt), skills.length ? `Use these skills: ${skills.join(", ")}.` : ""].filter(Boolean).join("\n\n");
  const schedule = obj(job.schedule);
  if (schedule.kind === "cron") return finish(name, str(schedule.expr), prompt, {});
  if (schedule.kind === "interval" && typeof schedule.minutes === "number") return finish(name, `${schedule.minutes}m`, prompt, {});
  if (schedule.kind === "once") {
    const at = onceAt(schedule.run_at);
    return "reason" in at ? { what: name, reason: at.reason } : finish(name, at.schedule, prompt, { once: true });
  }
  return { what: name, reason: `its schedule kind "${str(schedule.kind) || "unknown"}" is not one Agent X can run` };
}

/** One OpenClaw cron job, from its job store or the older `cron/jobs.json`. */
export function openClawJob(raw: unknown): ForeignJob | Skipped {
  const job = obj(raw);
  const name = str(job.name) || str(job.id) || str(job.jobId) || "unnamed job";
  const payload = obj(job.payload);
  const prompt = payload.kind === "agentTurn" ? str(payload.message) : payload.kind === "systemEvent" ? str(payload.text) : "";
  if (!prompt) return { what: name, reason: `it runs a "${str(payload.kind) || "unknown"}" payload, not a prompt` };
  const schedule = obj(job.schedule);
  if (schedule.kind === "cron") {
    const tz = str(schedule.tz);
    return finish(name, str(schedule.expr) || str(schedule.cron), prompt, tz && isValidTimeZone(tz) ? { tz } : {});
  }
  if (schedule.kind === "every") {
    const interval = everyMs(Number(schedule.everyMs));
    return interval ? finish(name, interval, prompt, {}) : { what: name, reason: "its repeat interval could not be read" };
  }
  if (schedule.kind === "at") {
    const at = onceAt(schedule.at ?? schedule.atMs);
    return "reason" in at ? { what: name, reason: at.reason } : finish(name, at.schedule, prompt, { once: true });
  }
  return { what: name, reason: `its schedule kind "${str(schedule.kind) || "unknown"}" is not one Agent X can run` };
}

/** Sort mapped jobs into the ones that can come over and the ones that cannot. */
export function sortJobs(mapped: Array<ForeignJob | Skipped>): { jobs: ForeignJob[]; skipped: Skipped[] } {
  const jobs: ForeignJob[] = [];
  const skipped: Skipped[] = [];
  const seen = new Set<string>();
  for (const m of mapped) {
    if ("reason" in m) { skipped.push({ what: `scheduled job "${m.what}"`, reason: m.reason }); continue; }
    if (seen.has(m.name)) continue;
    seen.add(m.name);
    jobs.push(m);
  }
  return { jobs, skipped };
}
