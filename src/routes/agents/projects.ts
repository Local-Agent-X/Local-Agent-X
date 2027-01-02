import type { RouteHandler, ServerContext } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import type { Project } from "../../agent-store/index.js";
import type { ProjectName } from "../../broker-transport/vendor/index.js";
import { seedProjectRosters } from "../../project-rosters.js";
import { createLogger } from "../../logger.js";
import { forgetSidebarChat, pinnedChats, projectPin, sidebarOrder } from "../../session/sidebar-order.js";
import { codeSessionFolder } from "../../session/project-folder.js";
import { broadcastProjectsChanged, codeFolderProject } from "../../agent-store/code-folder-project.js";
import { projectActivity } from "./project-activity.js";
import { browseCodeFolders } from "./code-folder-browse.js";
import { makeNewCodeFolder } from "./new-code-folder.js";

const logger = createLogger("routes.agents.projects");


export const handleProjectRoutes: RouteHandler = async (method, url, req, res, ctx: ServerContext, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  if (method === "POST" && url.pathname === "/api/projects/from-starter") {
    const body = await safeParseBody(req);
    if (!body || !body.name) { json(400, { error: "name required" }); return true; }
    const dup = ctx.projectStore.findByName(body.name as string);
    if (dup) { json(409, { error: `Project name '${body.name}' already exists`, existingId: dup.id, existing: dup }); return true; }
    const project = await createSeededProject({ name: body.name as string, description: (body.description as string) || "", agentIds: (body.agentIds as string[]) || [], workspace: body.workspace as string | undefined }, ctx);
    json(200, project); return true;
  }

  // The phone's Code side (broker-transport/device-paths.ts): the code folders,
  // and adding one, with nothing else of a project in or out.
  if (method === "GET" && url.pathname === "/api/code-folders") {
    json(200, ctx.projectStore.list().filter((p) => p.codeFolder).map(codeFolderView)); return true;
  }
  if (method === "POST" && url.pathname === "/api/code-folders") {
    const body = await safeParseBody(req);
    const folder = codeSessionFolder(typeof body?.workspace === "string" ? body.workspace : undefined);
    if (!folder) { json(400, { error: "That is not a folder on this computer." }); return true; }
    json(200, codeFolderView(await codeFolderProject(folder, ctx.projectStore))); return true;
  }
  if (method === "GET" && url.pathname === "/api/code-folders/browse") {
    const answer = await browseCodeFolders(url.searchParams.get("path") ?? "", ctx.projectStore);
    json(answer.status, answer.body); return true;
  }
  if (method === "POST" && url.pathname === "/api/code-folders/new") { await answerNewCodeFolder(await safeParseBody(req), ctx, json); return true; }

  // Every project by name, with when it was last used, for the phone to group
  // its chats by and list its projects, and making one
  // from a name alone (the same allowlist).
  if (method === "GET" && url.pathname === "/api/project-names") {
    const lastActivityAt = projectActivity(ctx.sessionStore);
    json(200, ctx.projectStore.list().map((p) => ({ ...projectNameView(p), lastActivityAt: lastActivityAt(p) }))); return true;
  }
  if (method === "POST" && url.pathname === "/api/project-names") {
    await createProjectByName(await safeParseBody(req), ctx, json); return true;
  }

  if (method === "GET" && url.pathname === "/api/projects") {
    json(200, ctx.projectStore.list()); return true;
  }
  if (method === "POST" && url.pathname === "/api/projects") {
    const body = await safeParseBody(req);
    if (body?.codeFolder === true) { await createCodeFolder(body, ctx, json); return true; }
    if (!body || !body.name) { json(400, { error: "name required" }); return true; }
    const dup = ctx.projectStore.findByName(body.name as string);
    if (dup) { json(409, { error: `Project name '${body.name}' already exists`, existingId: dup.id, existing: dup }); return true; }
    const project = await createSeededProject({ name: body.name as string, description: (body.description as string) || "", workspace: body.workspace as string | undefined, agentIds: (body.agentIds as string[]) || [], secretKeys: body.secretKeys as string[] | undefined, allowedTools: body.allowedTools as string[] | undefined }, ctx);
    json(200, project); return true;
  }
  if (method === "GET" && url.pathname.match(/^\/api\/projects\/proj-[^/]+$/)) {
    const id = url.pathname.split("/").pop()!;
    const project = ctx.projectStore.get(id);
    if (!project) { json(404, { error: "Project not found" }); return true; }
    json(200, project); return true;
  }
  if (method === "PUT" && url.pathname.match(/^\/api\/projects\/proj-[^/]+$/)) {
    const id = url.pathname.split("/").pop()!;
    const body = await safeParseBody(req);
    if (!body) { json(400, { error: "Invalid JSON" }); return true; }
    // The instructions are the owner's words, saved through the project's page
    // (routes/agents/project-page.ts), which the agent cannot reach; this route it can.
    const { instructions: _ownersWords, ...fields } = body;
    const updated = ctx.projectStore.update(id, fields as Partial<Project>);
    if (!updated) { json(404, { error: "Project not found" }); return true; }
    await broadcastProjectsChanged();
    json(200, updated); return true;
  }
  if (method === "DELETE" && url.pathname.match(/^\/api\/projects\/proj-[^/]+$/)) {
    const id = url.pathname.split("/").pop()!;
    // Write a tombstone BEFORE the local delete so the intent survives
    // a sync pull from a machine that still has this project. Without
    // the tombstone, a remote agent-projects.json overwrites local
    // and the project comes back on next pull.
    try {
      const proj = ctx.projectStore.get(id);
      const { join } = await import("node:path");
      const { getLaxDir } = await import("../../lax-data-dir.js");
      const { projectTombstonePaths, tombstoneProject } = await import("../../sync/project-tombstones.js");
      const dataDir = getLaxDir();
      const syncDir = join(dataDir, "sync-repo");
      tombstoneProject(projectTombstonePaths(dataDir, syncDir), id, proj?.name);
    } catch (e) {
      logger.warn(`[sync] project tombstone write failed for ${id}: ${(e as Error).message}`);
    }
    const deleted = ctx.projectStore.delete(id);
    if (deleted) {
      unpinProject(id, ctx);
      try { ctx.agentSync.notifyChange(`project-delete:${id}`); } catch {}
      await broadcastProjectsChanged();
    }
    json(deleted ? 200 : 404, { ok: true }); return true;
  }
  if (method === "POST" && url.pathname.match(/^\/api\/projects\/proj-[^/]+\/agents$/)) {
    const id = url.pathname.split("/")[3];
    const body = await safeParseBody(req);
    if (!body || !body.agentId) { json(400, { error: "agentId required" }); return true; }
    const ok = ctx.projectStore.addAgent(id, body.agentId as string);
    if (ok) await broadcastProjectsChanged();
    json(ok ? 200 : 404, { ok: true }); return true;
  }
  if (method === "DELETE" && url.pathname.match(/^\/api\/projects\/proj-[^/]+\/agents$/)) {
    const id = url.pathname.split("/")[3];
    const body = await safeParseBody(req);
    if (!body || !body.agentId) { json(400, { error: "agentId required" }); return true; }
    const ok = ctx.projectStore.removeAgent(id, body.agentId as string);
    if (ok) await broadcastProjectsChanged();
    json(ok ? 200 : 404, { ok: true }); return true;
  }

  return false;
};

/**
 * Create a project, hire its agents and tell open tabs. The seeded agentIds
 * become real roster entries (the L3 source of truth): without that, a project
 * created with agentIds:[...] looked populated on disk but had zero hires for
 * the Team tab / org chart / membership reads.
 */
async function createSeededProject(fields: Parameters<ServerContext["projectStore"]["create"]>[0], ctx: ServerContext): Promise<Project> {
  const project = ctx.projectStore.create(fields);
  await seedProjectRosters(project.id, fields.agentIds, ctx.projectStore);
  await broadcastProjectsChanged();
  return project;
}

/** A deleted project leaves the pins, and every window and the phone are told. */
function unpinProject(id: string, ctx: ServerContext): void {
  const pin = projectPin(id);
  if (!pinnedChats().includes(pin)) return;
  forgetSidebarChat(pin);
  ctx.broadcastAll({ type: "settings_changed", settings: { pinnedChats: pinnedChats(), sidebarOrder: sidebarOrder() } });
}

/** The longest name a paired phone may give a project. */
const MAX_PHONE_PROJECT_NAME = 80;

/**
 * POST /api/project-names: a paired phone making an ordinary project. The name
 * is the only field read, so a phone can't set a folder, agents, secrets or
 * tools; and a taken name is refused without the project that holds it.
 */
async function createProjectByName(
  body: Record<string, unknown> | null,
  ctx: ServerContext,
  json: (status: number, data: unknown) => void,
): Promise<void> {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) { json(400, { error: "name required" }); return; }
  if (name.length > MAX_PHONE_PROJECT_NAME) { json(400, { error: `A project name can be at most ${MAX_PHONE_PROJECT_NAME} characters.` }); return; }
  if (ctx.projectStore.findByName(name)) { json(409, { error: `Project name '${name}' already exists` }); return; }
  json(200, projectNameView(await createSeededProject({ name, description: "", agentIds: [] }, ctx)));
}

/**
 * POST /api/projects with `codeFolder: true`: the sidebar's Code side adding a
 * folder. The folder must be a real directory; adding one that is already a
 * code folder returns it, and a name another project holds gets the parent
 * folder's name beside it, so two checkouts called `app` can both be added.
 */
async function createCodeFolder(
  body: Record<string, unknown>,
  ctx: ServerContext,
  json: (status: number, data: unknown) => void,
): Promise<void> {
  const folder = codeSessionFolder(typeof body.workspace === "string" ? body.workspace : undefined);
  if (!folder) { json(400, { error: "That is not a folder on this computer." }); return; }
  json(200, await codeFolderProject(folder, ctx.projectStore));
}

/** POST /api/code-folders/new: a paired phone making a folder to code in, not typing a path. */
async function answerNewCodeFolder(
  body: Record<string, unknown> | null,
  ctx: ServerContext,
  json: (status: number, data: unknown) => void,
): Promise<void> {
  const made = await makeNewCodeFolder(body?.parent, body?.name, ctx.projectStore);
  if ("project" in made) { json(200, codeFolderView(made.project)); return; }
  json(made.status, { error: made.error, code: made.code });
}

/** A code folder as /api/code-folders shows it: what a session is filed under. */
function codeFolderView(p: Project): { id: string; name: string; workspace: string } {
  return { id: p.id, name: p.name, workspace: p.workspace ?? "" };
}

/** A project as /api/project-names shows it: no folder, agents, secrets or tools. */
function projectNameView(p: Project): ProjectName {
  return { id: p.id, name: p.name, codeFolder: p.codeFolder === true };
}
