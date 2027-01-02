import { cronJobView } from "./cron/job-view.js";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse, safeParseBody, safeErrorMessage } from "../../server-utils.js";
import { isProfileName } from "../../autonomy/profiles.js";
import { agentMissionRefusal, agentToggleRefusal, missionRoleRefusal } from "../../cron/job-authority.js";
import { MISSIONS_CHANGED_FRAME } from "../../cron/mission-changes.js";
import { isImageEngine } from "../../tools/image-tools/image-engine.js";
import { parseSecretPlan, type SecretPlanPair } from "../../cron/job-secret-plan.js";
import type { CronJobOptions } from "../../cron/cron-service.js";
import { parseAllowedTools } from "../../cron/job-tool-limit.js";
import { handleCronReportRoutes } from "./cron/reports.js";
import { handleCronRunRoutes } from "./cron/runs.js";

/** Check a job body's image engine, browser choice and key plan, and put each
 *  in the form the service stores; why one is not valid, or null. An empty
 *  engine clears the field back to the Settings → Media default, false takes
 *  the job off the user's logins, an empty plan removes the job's plan, and
 *  null or an empty tool list removes the job's tool limit. */
function normalizeMissionBody(body: Record<string, unknown>): string | null {
  if (body.allowedTools !== undefined) {
    const limit = parseAllowedTools(body.allowedTools);
    if ("error" in limit) return limit.error;
    body.allowedTools = "tools" in limit ? limit.tools : undefined;
  }
  if (body.imageEngine !== undefined && body.imageEngine !== "" && !isImageEngine(body.imageEngine)) return `Invalid imageEngine "${String(body.imageEngine)}": grok or chatgpt`;
  if (body.useSignedInBrowser !== undefined && typeof body.useSignedInBrowser !== "boolean") return "useSignedInBrowser must be true or false";
  if (body.imageEngine === "") body.imageEngine = undefined;
  if (body.useSignedInBrowser === false) body.useSignedInBrowser = undefined;
  if (body.secretPlan === undefined) return null;
  const parsed = parseSecretPlan(body.secretPlan);
  if ("error" in parsed) return parsed.error;
  body.secretPlan = parsed.plan.length > 0 ? parsed.plan : undefined;
  return null;
}

type MissionBody = { provider?: string; model?: string; profile?: string; imageEngine?: unknown; useSignedInBrowser?: unknown; secretPlan?: unknown; allowedTools?: unknown };

/** The options a new job is created with, from a checked body. Saving the
 *  Missions page is the user's approval of its key plan: no card. */
function missionOptions(body: MissionBody, tz: string | undefined): CronJobOptions {
  return {
    provider: body.provider, model: body.model, profile: body.profile as CronJobOptions["profile"], tz,
    ...(isImageEngine(body.imageEngine) ? { imageEngine: body.imageEngine } : {}),
    ...(body.useSignedInBrowser === true ? { useSignedInBrowser: true } : {}),
    ...(Array.isArray(body.secretPlan) ? { secretPlan: body.secretPlan as SecretPlanPair[] } : {}),
    ...(Array.isArray(body.allowedTools) ? { allowedTools: body.allowedTools as string[] } : {}),
  };
}

/** Whoever may not change or run missions is refused here, once for every call
 *  that does; the calls below hold the agent to its own rules. */
export const handleCronRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const refusal = method !== "GET" && /^\/api\/cron(\/|$)/.test(url.pathname) ? missionRoleRefusal(role) : null;
  if (refusal) { jsonResponse(res, 403, { error: refusal }, req); return true; }
  return answerMissionRoute(method, url, req, res, ctx, role);
};

const answerMissionRoute: RouteHandler = async (method, url, req, res, ctx, role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  // A route that changes a mission tells every tab through CronService, which
  // raises one notice per change (cron/mission-changes.ts); routes don't broadcast.

  // ── Scheduled Missions ──
  if (method === "GET" && (url.pathname === "/api/missions" || url.pathname === "/api/cron" || url.pathname === "/api/schedules")) {
    const jobs = ctx.cronService.list();
    json(200, { missions: jobs.map(j => ({
      ...cronJobView(j),
      nextRunAt: ctx.cronService.getNextRunAt(j),
      isRunning: ctx.cronService.isRunning(j.id),
    })), settings: ctx.cronService.getSettings() }); return true;
  }
  // Natural-language → schedule translation for the New Mission form. The
  // model produces a cron/interval; the deterministic parser validates it
  // before we ever hand it back, so a mis-read can't schedule garbage. Returns
  // { ok:false } (not an error) when the phrase is too vague / the model is
  // unavailable — the UI then asks the user to use the picker or refine.
  if (method === "POST" && url.pathname === "/api/cron/parse-schedule") {
    const body = await safeParseBody(req) as { text?: string; tz?: string } | null;
    if (!body || typeof body.text !== "string" || !body.text.trim()) { json(400, { error: "text is required" }); return true; }
    try {
      const { parseScheduleNL } = await import("../../cron/schedule-nl.js");
      const parsed = await parseScheduleNL(body.text, { tz: typeof body.tz === "string" ? body.tz : undefined, nowISO: new Date().toISOString() });
      if (!parsed) { json(200, { ok: false }); return true; }
      // Echo the next run so the UI preview is authoritative (server computes it
      // with the same tz-aware logic that actually schedules the job).
      const nextRunAt = ctx.cronService.getNextRunAt({
        id: "preview", name: "preview", schedule: parsed.schedule, prompt: "", enabled: true, createdAt: "",
        ...(body.tz ? { tz: body.tz } : {}),
      });
      json(200, { ok: true, schedule: parsed.schedule, description: parsed.description, nextRunAt });
    } catch (e) { json(200, { ok: false, error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "POST" && url.pathname === "/api/cron") {
    const body = await safeParseBody(req) as { name?: string; schedule?: string; prompt?: string; systemJob?: boolean; tz?: string } & MissionBody;
    if (!body.name || !body.schedule || !body.prompt) { json(400, { error: "name, schedule, and prompt are required" }); return true; }
    if (role === "agent") {
      // A name already in use rewrites that mission's schedule and prompt (CronService.create).
      const existing = ctx.cronService.list().find((j) => j.name === body.name);
      const refusal = agentMissionRefusal(body, existing);
      if (refusal) { json(403, { error: refusal }); return true; }
    }
    if (body.profile !== undefined && !isProfileName(body.profile)) { json(400, { error: `Invalid profile "${body.profile}"` }); return true; }
    const fieldError = normalizeMissionBody(body);
    if (fieldError) { json(400, { error: fieldError }); return true; }
    const tz = typeof body.tz === "string" && body.tz.trim() ? body.tz.trim() : undefined;
    try {
      const job = ctx.cronService.create(body.name, body.schedule, body.prompt, body.systemJob, missionOptions(body, tz));
      json(200, { ok: true, job: cronJobView(job) });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "PATCH" && url.pathname.startsWith("/api/cron/")) {
    const id = url.pathname.split("/").pop()!;
    const body = await safeParseBody(req) as Record<string, unknown> | null; if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    if (role === "agent") {
      const refusal = agentMissionRefusal(body, ctx.cronService.get(id));
      if (refusal) { json(403, { error: refusal }); return true; }
    }
    if (body.profile !== undefined && !isProfileName(body.profile)) { json(400, { error: "Invalid profile" }); return true; }
    // "" clears the engine back to the default, false the browser grant, [] the key plan.
    const fieldError = normalizeMissionBody(body);
    if (fieldError) { json(400, { error: fieldError }); return true; }
    try {
      const job = ctx.cronService.update(id, body);
      if (!job) { json(404, { error: "Job not found" }); return true; }
      if (body.enabled !== undefined) ctx.cronService.tellAgent(job);
      json(200, { ok: true, job: cronJobView(job) });
    } catch (e) { json(400, { error: safeErrorMessage(e) }); }
    return true;
  }
  if (method === "DELETE" && url.pathname.match(/^\/api\/cron\/[^/]+$/)) {
    json(200, { ok: true, deleted: await ctx.cronService.delete(url.pathname.split("/").pop()!) }); return true;
  }
  if (method === "POST" && url.pathname.match(/^\/api\/cron\/[^/]+\/toggle$/)) {
    const id = url.pathname.split("/")[3];
    const refusal = role === "agent" ? agentToggleRefusal(ctx.cronService.get(id)) : null;
    if (refusal) { json(403, { error: refusal }); return true; }
    const job = ctx.cronService.toggle(id);
    if (!job) { json(404, { error: "Job not found" }); return true; }
    json(200, { ok: true, job: cronJobView(job) }); return true;
  }
  if (await handleCronRunRoutes(method, url, req, res, ctx, role)) return true;
  if (method === "POST" && url.pathname.match(/^\/api\/cron\/[^/]+\/clear-error$/)) {
    const id = url.pathname.split("/")[3];
    const cleared = ctx.cronService.clearLastError(id);
    if (!cleared) { json(404, { error: "Job not found" }); return true; }
    json(200, { ok: true, job: cronJobView(ctx.cronService.get(id)!) });
    return true;
  }
  // "Clear sign-ins": wipe the job's own browser profile. The job keeps its
  // schedule and next browses signed out. Never the user's signed-in profile.
  if (method === "POST" && url.pathname.match(/^\/api\/cron\/[^/]+\/clear-sign-ins$/)) {
    const id = url.pathname.split("/")[3];
    if (role === "agent") { json(403, { error: "Only the user can clear a mission's sign-ins" }); return true; }
    if (!ctx.cronService.get(id)) { json(404, { error: "Job not found" }); return true; }
    try {
      const { clearJobBrowserProfile } = await import("../../browser/job-browser-profile.js");
      await clearJobBrowserProfile(id);
    } catch (e) { json(500, { error: safeErrorMessage(e) }); return true; }
    // Not a change to the job, so the service raises nothing: tell the tabs here.
    ctx.broadcastAll(MISSIONS_CHANGED_FRAME);
    json(200, { ok: true });
    return true;
  }
  if (method === "POST" && url.pathname === "/api/cron/settings") {
    const body = await safeParseBody(req); if (body === null) { json(400, { error: "Invalid JSON" }); return true; }
    ctx.cronService.updateSettings(body);
    json(200, { ok: true, settings: ctx.cronService.getSettings() }); return true;
  }
  if (await handleCronReportRoutes(method, url, req, res, ctx, role)) return true;

  return false;
};
