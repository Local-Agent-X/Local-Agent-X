/**
 * Agent-facing tools that wrap the CronService.
 *
 * Tools registered here are exposed to the model via the tool registry and
 * enable scheduling/inspection of recurring missions from a chat.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CronService, CronJob } from "./cron-service.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { blocked } from "../tools/result-helpers.js";
import { agentMissionRefusal, agentToggleRefusal } from "./job-authority.js";
import { grantSecretPlanFromChat, SECRET_PLAN_PARAMETER } from "./secret-plan-card.js";
import { inboxAgentNote } from "../inbox/producers.js";
import { describeToolLimit, parseAllowedTools } from "./job-tool-limit.js";
import { getProfile } from "../autonomy/profiles.js";
import { getSessionProject } from "../session/project.js";
import { sessionIdOf } from "../tool-execution/internal-args.js";
import { underAppSetting, type LaterWork } from "../autonomy/later-work.js";

/** The mission tools' `allowed_tools`: a job's tool limit (job-tool-limit.ts). */
const ALLOWED_TOOLS_PARAMETER = {
  type: "array",
  items: { type: "string" },
  description:
    "Optional: the only tools the mission's runs may use, by exact name (e.g. [\"email_read\", \"email_move\", \"notify_user\"]). " +
    "A run is offered only these and refused any other, so a job that must not write files gets no write tools. " +
    "You may set a limit or shorten one; adding a tool or removing the limit is the user's, on the Missions page. Omit for no limit.",
};

/** The parsed `allowed_tools`, or the reason it is not valid. */
function toolLimitArg(raw: unknown): { tools?: string[] } | { error: string } {
  if (raw === undefined) return {};
  const parsed = parseAllowedTools(raw);
  if ("error" in parsed) return parsed;
  return "tools" in parsed ? { tools: parsed.tools } : { error: "Only the user can remove a mission's tool limit, on the Missions page. To set one, name at least one tool." };
}

/** How a mission tells the user something at run time: the line every mission
 *  prompt that should reach the user is written to use (mission_schedule_create). */
export const NOTIFY_USER_GUIDANCE =
  "A reminder, or anything the user should hear when the mission runs, goes to them with notify_user " +
  "(their inbox, and their phone rings for it): write the prompt as 'Call notify_user with title \"Reminder: ...\"'. " +
  "Use telegram_send, whatsapp_send, discord_send or slack_send only when the user asked for that channel.";

/** How a one-time mission is made (mission_schedule_create `once`). */
export const ONE_TIME_GUIDANCE =
  "For something that should happen one time (a reminder, or a report for a date), pass once: true with a cron for that date and time: " +
  "the mission switches itself off after it runs and keeps its report, so the prompt never needs to switch it off.";

const refused = (reason: string): ToolResult => blocked(reason, {
  layer: "job-authority",
  recovery: "Only the user can make this change, on the Missions page. Tell them exactly what to change; to add a separate mission instead, create one under a new name.",
});

/**
 * A mission by its id, or by its exact name when one mission has it. A
 * scheduled run is told its own mission's name ("then delete this mission"),
 * and passing that to an id-only lookup answered "Job not found": the reminder
 * stayed scheduled, and the run reported it had cleaned up (2026-10-24).
 */
function findJob(cron: CronService, ref: unknown): CronJob | null {
  const key = String(ref ?? "").trim();
  if (!key) return null;
  const byId = cron.get(key);
  if (byId) return byId;
  const named = cron.list().filter((j) => j.name.toLowerCase() === key.toLowerCase());
  return named.length === 1 ? named[0] : null;
}

/** Which of a mission's fields a yes to it is a yes to: what runs, when, and under
 *  which setting and grants. The rest is the scheduler's record of its runs, which
 *  changes with every run and voids no yes. A new field is put on one side here. */
const IS_COVERED: Record<keyof CronJob, boolean> = {
  id: true, name: true, prompt: true, provider: true, model: true, imageEngine: true, agent: true, projectId: true,
  schedule: true, tz: true, once: true,
  profile: true, useSignedInBrowser: true, secretPlan: true, allowedTools: true,
  enabled: false, systemJob: false, createdAt: false,
  lastRun: false, lastResult: false, lastReportPath: false, lastStatus: false, lastErrorMessage: false, lastSuccessAt: false,
  consecutiveFailures: false, pausedAfterFailures: false, finished: false, intervalSince: false, runningSince: false,
};
const YES_COVERS = (Object.keys(IS_COVERED) as Array<keyof CronJob>).filter((field) => IS_COVERED[field]);

/** What a mission's runs go by: the profile the user gave it, else the app's setting.
 *  One that is there already is shown as it will be once `args` are applied, and a yes
 *  is to the mission as it stands, whatever its name. */
function missionRunsUnder(job: CronJob | null | undefined, args: Record<string, unknown> = {}): readonly LaterWork[] {
  if (!job) return [underAppSetting()];
  const after = (key: "schedule" | "prompt"): string => (typeof args[key] === "string" ? args[key] : job[key]);
  const does = {
    says: `The mission "${job.name}" (${after("schedule")}) will do this: ${after("prompt")}`,
    is: createHash("sha256").update(JSON.stringify(YES_COVERS.map((field) => [field, job[field]]))).digest("hex"),
  };
  return [{ ...(job.profile ? { of: "job", profile: getProfile(job.profile) } as const : underAppSetting()), does }];
}

/** A miss is an error, so neither the model nor the outcome check reads it as done. */
const notFound = (ref: unknown): ToolResult => ({
  content: `No mission with id or name "${String(ref ?? "")}". mission_schedule_list shows each mission's id and name.`,
  isError: true,
});

/** notify_user: the agent writes to the user in the app from a run with no
 *  chat in front of them. Registered with the missions because a scheduled
 *  run is where it is needed; any run whose audience has it may call it. */
function notifyUserTool(): ToolDefinition {
  return {
    name: "notify_user",
    description:
      "Write to the user in the app: the message lands in their inbox as 'Your agent writes to you', and their phone rings " +
      "if they turned that alert on. Use it when a scheduled or background run has something the user should see now: a " +
      "reminder, or a result they asked to be told about. 'title' is the one line the phone shows; 'message' is optional detail.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "One short line, e.g. \"Reminder: feed the cat\"" },
        message: { type: "string", description: "Optional detail under the title" },
      },
      required: ["title"],
    },
    async execute(args) {
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (!title) return { content: "notify_user needs a 'title': the line the user reads.", isError: true };
      const body = typeof args.message === "string" ? args.message.trim() : "";
      if (!inboxAgentNote({ title, body })) return { content: "The message could not be recorded in the user's inbox.", isError: true };
      return { content: `Sent to the user: "${title}".` };
    },
  };
}

export function createCronTools(cron: CronService): ToolDefinition[] {
  return [
    notifyUserTool(),
    {
      name: "mission_schedule_list",
      description: "List all scheduled missions",
      parameters: { type: "object", properties: {} },
      async execute() {
        const jobs = cron.list();
        if (jobs.length === 0) return { content: "No scheduled jobs." };
        const list = jobs.map(j =>
          `• ${j.name} [${j.id}] — ${j.schedule} — ${j.enabled ? "✅ enabled" : "⏸️ disabled"}${j.lastRun ? ` — last run: ${j.lastRun}` : ""}`
        ).join("\n");
        return { content: list };
      },
    },
    {
      name: "mission_schedule_create",
      compactDescription: "Schedule a recurring mission: `schedule` is an interval ('5m', '1h') or cron ('*/5 * * * *'); `prompt` runs each time; same name updates the job. Each run is a full billed session — pick the longest interval that works.",
      description: `Schedule a recurring mission. Schedule can be an interval ('5m', '1h', '30s') or cron expression ('*/5 * * * *'). Prompt is what the agent will execute each run. If a job with the same name exists, it will be updated rather than duplicated. Each run is a fresh full-context session billed at the job's model — pick the longest interval that still meets the need, and reserve tight intervals (under ~15m) for genuinely time-sensitive missions. ${ONE_TIME_GUIDANCE} ${NOTIFY_USER_GUIDANCE}`,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Job name" },
          schedule: { type: "string", description: "Cron expression or interval (e.g., '5m', '1h', '*/30 * * * *')" },
          prompt: { type: "string", description: "The prompt/instruction to execute each run" },
          timezone: { type: "string", description: "Optional IANA timezone the cron expression runs in (e.g. 'America/New_York', 'Europe/London'). Omit for the server's local time. Ignored for fixed intervals. If the user gives a clock time (e.g. '9am daily'), set this to their timezone so it fires at their local time." },
          secrets: SECRET_PLAN_PARAMETER,
          once: { type: "boolean", description: "Run one time only, then switch the mission off, keeping its report (a reminder or a report for a date). Default: recurring." },
          allowed_tools: ALLOWED_TOOLS_PARAMETER,
        },
        required: ["name", "schedule", "prompt"],
      },
      // A name already in use is that mission.
      runsUnder: (args) => missionRunsUnder(cron.list().find((j) => j.name === String(args.name)), args),
      async execute(args) {
        const name = String(args.name);
        const schedule = String(args.schedule);
        const prompt = String(args.prompt);
        const limit = toolLimitArg(args.allowed_tools);
        if ("error" in limit) return { content: limit.error, isError: true };
        // A name already in use rewrites that mission's schedule and prompt (CronService.create).
        const refusal = agentMissionRefusal({ schedule, prompt, ...(limit.tools ? { allowedTools: limit.tools } : {}) }, cron.list().find((j) => j.name === name));
        if (refusal) return refused(refusal);
        const tz = typeof args.timezone === "string" && args.timezone.trim() ? args.timezone.trim() : undefined;
        const once = args.once === true;
        const projectId = getSessionProject(sessionIdOf(args) ?? "");
        const job = cron.create(name, schedule, prompt, undefined, { tz, ...(projectId ? { projectId } : {}), ...(once ? { once } : {}), ...(limit.tools ? { allowedTools: limit.tools } : {}) });
        const keys = await grantSecretPlanFromChat(cron, job, args.secrets, args, "mission_schedule_create");
        const when = job.once ? `runs once at ${job.schedule}, then switches itself off` : `runs every ${job.schedule}`;
        const tools = job.allowedTools?.length ? `; ${describeToolLimit(job.allowedTools)}` : "";
        return { content: `Created job "${job.name}" (${job.id}) — ${when}${job.tz ? ` (${job.tz})` : ""}${tools}${keys}` };
      },
    },
    {
      name: "mission_schedule_delete",
      description: "Delete a scheduled mission by its ID or exact name",
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Job ID or exact mission name" } },
        required: ["id"],
      },
      async execute(args) {
        const job = findJob(cron, args.id);
        if (!job || !(await cron.delete(job.id))) return notFound(args.id);
        return { content: `Deleted mission "${job.name}" (${job.id}).` };
      },
    },
    {
      name: "mission_schedule_update",
      description: "Update an existing scheduled mission. Provide the id (use mission_schedule_list to find it) and any fields to change: name, schedule, prompt, timezone, allowed_tools (the only tools its runs may use; you may shorten a limit, never widen or remove it), or secrets (saved keys the job may send, each approved by the user). Other fields stay the same. When changing the schedule, remember each run is a fresh full-context session billed at the job's model — prefer the longest interval that still meets the need.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Job ID or exact mission name (from mission_schedule_list)" },
          name: { type: "string", description: "New name (optional)" },
          schedule: { type: "string", description: "New cron expression or interval (optional)" },
          prompt: { type: "string", description: "New prompt that the agent will execute each run (optional)" },
          timezone: { type: "string", description: "New IANA timezone for the cron expression (optional, e.g. 'America/New_York'). Pass an empty string to clear it back to server local time." },
          allowed_tools: ALLOWED_TOOLS_PARAMETER,
          secrets: SECRET_PLAN_PARAMETER,
        },
        required: ["id"],
      },
      runsUnder: (args) => missionRunsUnder(findJob(cron, args.id), args),
      async execute(args) {
        const updates: Record<string, string | string[]> = {};
        if (typeof args.name === "string") updates.name = args.name;
        if (typeof args.schedule === "string") updates.schedule = args.schedule;
        if (typeof args.prompt === "string") updates.prompt = args.prompt;
        if (typeof args.timezone === "string") updates.tz = args.timezone.trim();
        const limit = toolLimitArg(args.allowed_tools);
        if ("error" in limit) return { content: limit.error, isError: true };
        if (limit.tools) updates.allowedTools = limit.tools;
        if (Object.keys(updates).length === 0 && args.secrets === undefined) {
          return { content: "No fields to update. Provide name, schedule, prompt, timezone, allowed_tools, or secrets.", isError: true };
        }
        const found = findJob(cron, args.id);
        if (!found) return notFound(args.id);
        const refusal = agentMissionRefusal(updates, found);
        if (refusal) return refused(refusal);
        let job: CronJob | null;
        try {
          job = Object.keys(updates).length > 0 ? cron.update(found.id, updates) : found;
        } catch (e) {
          return { content: (e as Error).message, isError: true };
        }
        if (!job) return notFound(args.id);
        const keys = await grantSecretPlanFromChat(cron, job, args.secrets, args, "mission_schedule_update");
        const changed = Object.keys(updates).map(k => k === "tz" ? "timezone" : k === "allowedTools" ? `tool limit: ${describeToolLimit(job!.allowedTools)}` : k).join(", ");
        return { content: `Updated mission "${job.name}"${changed ? ` (${changed})` : ""}.${keys}` };
      },
    },
    {
      name: "mission_schedule_toggle",
      description: "Enable or disable a scheduled mission. A paused job of one of the user's personal agents is resumed with agent_change (resume_jobs) instead",
      // Switching one off leaves nothing to run, and a paused job of an agent's is
      // refused here: the card that asks about it is agent_change's.
      runsUnder: (args) => {
        const job = findJob(cron, args.id);
        return job && !job.enabled && !agentToggleRefusal(job) ? missionRunsUnder(job) : [];
      },
      parameters: {
        type: "object",
        properties: { id: { type: "string", description: "Job ID or exact mission name" } },
        required: ["id"],
      },
      async execute(args) {
        const found = findJob(cron, args.id);
        const refusal = agentToggleRefusal(found);
        if (refusal) return blocked(refusal, { layer: "job-authority", recovery: "Call agent_change with resume_jobs (tool_search finds it): the user is asked, and their yes resumes the job." });
        const job = found ? cron.toggle(found.id) : null;
        if (!job) return notFound(args.id);
        return { content: `Job "${job.name}" is now ${job.enabled ? "enabled" : "disabled"}.` };
      },
    },
    {
      name: "mission_schedule_reports",
      description: "List or read saved reports for a scheduled mission. Without read_latest, lists all reports. With read_latest, returns the most recent report content.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Job ID (optional — if omitted, searches by name)" },
          name: { type: "string", description: "Job name to search (partial match)" },
          read_latest: { type: "boolean", description: "If true, return the full content of the latest report" },
        },
      },
      async execute(args) {
        let job: CronJob | null = null;
        if (args.id) {
          job = cron.get(String(args.id));
        } else if (args.name) {
          const needle = String(args.name).toLowerCase();
          job = cron.list().find(j => j.name.toLowerCase().includes(needle)) || null;
        }
        if (!job) return { content: "No matching job found. Use mission_schedule_list to see all missions." };

        const reportsDir = join(cron.getDataDir(), "cron", "reports", job.id);
        if (!existsSync(reportsDir)) return { content: `Job "${job.name}" has no saved reports yet.` };

        const files = readdirSync(reportsDir).filter(f => f.endsWith(".md")).sort();
        if (files.length === 0) return { content: `Job "${job.name}" has no saved reports yet.` };

        if (args.read_latest) {
          const latest = files[files.length - 1];
          const content = readFileSync(join(reportsDir, latest), "utf-8");
          return { content: `## Latest report: ${latest}\n\n${content}` };
        }

        const listing = files.map((f, i) => `${i + 1}. ${f}`).join("\n");
        return { content: `## ${job.name} — ${files.length} reports\n\nReport dir: ${reportsDir}\nWorkspace: workspace/missions/${job.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}/\n\n${listing}` };
      },
    },
  ];
}
