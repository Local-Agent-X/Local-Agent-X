/**
 * A project's page: its name, the instructions the owner wrote, its files and
 * its memory, for the desktop page and the paired phone
 * (broker-transport/device-paths.ts). A code folder is not a project here.
 *
 * The instructions are read by every chat in the project as the owner's own
 * words, so only the operator changes anything here, and the agent reaches no
 * part of it (rbac-agent-denials.ts). The page carries no folder, agent,
 * secret or tool of the project: those stay on /api/projects.
 */
import { statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { PROJECT_INSTRUCTIONS_MAX_CHARS, projectInstructions, saveProjectInstructions } from "../../agent-store/project-instructions.js";
import { broadcastProjectsChanged } from "../../agent-store/code-folder-project.js";
import type { Project } from "../../agent-store/index.js";
import { DOCUMENT_EXTENSIONS } from "../../memory/project-docs/extract.js";
import { projectBriefPath, readProjectBrief } from "../../memory/project-brief.js";
import { displayCopy } from "../../session/display-copy.js";
import type { RouteHandler, ServerContext } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { projectActivity } from "./project-activity.js";
import { addProjectDocuments, addUploadedDocuments, multipartFiles, projectDocuments, removeProjectDocument } from "./project-documents.js";

const PAGE_PATH = /^\/api\/project-page\/(proj-[A-Za-z0-9_-]+)(\/instructions|\/files(?:\/([^/]+))?)?$/;
/** The most files one request names of those already uploaded. */
const MAX_UPLOADS_NAMED = 20;

type Answer = [status: number, data: unknown];

export const handleProjectPageRoutes: RouteHandler = async (method, url, req, res, ctx, role) => {
  const match = PAGE_PATH.exec(url.pathname);
  if (!match) return false;
  const [, id, part, file] = match;
  const answer = (a: Answer): true => { jsonResponse(res, a[0], a[1], req); return true; };
  const action = !part ? "GET" : part === "/instructions" ? "PUT" : file ? "DELETE" : "POST";
  if (method !== action) return false;
  if (method !== "GET" && role !== "operator") return answer([403, { error: "Only the owner changes a project's page." }]);
  const project = ctx.projectStore.get(id);
  if (!project || project.codeFolder) return answer([404, { code: "no_project", error: "There is no project with this id." }]);

  if (method === "GET") return answer([200, await pageOf(project, ctx)]);
  if (method === "PUT") return answer(await saveInstructions(project.id, await safeParseBody(req), ctx));
  if (method === "DELETE") return answer(await removeFile(project.id, file));
  const added = await addFiles(project.id, req, ctx);
  answer(added);
  // What is left of a body that was too large is not read.
  if (added[0] === 413) req.destroy();
  return true;
};

async function pageOf(project: Project, ctx: ServerContext): Promise<unknown> {
  return {
    id: project.id,
    name: project.name,
    lastActivityAt: projectActivity(ctx.sessionStore)(project),
    instructions: projectInstructions(project),
    files: projectDocuments(project.id),
    memory: await memoryOf(project.id),
    // What can be added, for a device to refuse the rest before sending it.
    accepts: [...DOCUMENT_EXTENSIONS],
    maxFileBytes: ctx.config.maxUploadBytes,
  };
}

/** The project's brief (memory/project-brief.ts), which its chats keep, with
 *  any key noted in it masked as in a chat's own rows. */
async function memoryOf(projectId: string): Promise<{ text: string; updatedAt: number | null }> {
  const text = displayCopy(await readProjectBrief(projectId));
  const path = projectBriefPath(projectId);
  if (!text || !path) return { text: "", updatedAt: null };
  try { return { text, updatedAt: Math.round(statSync(path).mtimeMs) }; } catch { return { text, updatedAt: null }; }
}

async function saveInstructions(projectId: string, body: Record<string, unknown> | null, ctx: ServerContext): Promise<Answer> {
  if (typeof body?.text !== "string" || typeof body.baseVersion !== "string") return [400, { error: "text and baseVersion are required." }];
  const save = saveProjectInstructions(ctx.projectStore, projectId, body.text, body.baseVersion);
  if (save.saved) {
    await broadcastProjectsChanged();
    return [200, { instructions: save.instructions }];
  }
  if (save.code === "changed") return [409, { code: "changed", instructions: save.instructions, error: "These instructions were changed somewhere else meanwhile." }];
  if (save.code === "too_long") return [413, { code: "too_long", max: PROJECT_INSTRUCTIONS_MAX_CHARS, error: `Instructions can be at most ${PROJECT_INSTRUCTIONS_MAX_CHARS} characters.` }];
  return [404, { code: "no_project", error: "There is no project with this id." }];
}

/** Files sent whole (the desktop, multipart), or named of those the phone
 *  already uploaded: its tunnel carries text, which would corrupt a PDF. */
async function addFiles(projectId: string, req: IncomingMessage, ctx: ServerContext): Promise<Answer> {
  const maxBytes = ctx.config.maxUploadBytes;
  let result;
  if (/^application\/json\b/i.test(req.headers["content-type"] ?? "")) {
    const uploads = uploadsNamed(await safeParseBody(req));
    if (!uploads) return [400, { error: `uploads must name 1 to ${MAX_UPLOADS_NAMED} files, each with its url and name.` }];
    result = addUploadedDocuments(projectId, uploads);
    if (!result) return [400, { code: "no_upload", error: "None of these files is here. Send them again." }];
  } else {
    const sent = await multipartFiles(req, maxBytes);
    if ("problem" in sent) {
      return sent.problem === "too_large"
        ? [413, { code: "too_large", maxBytes, error: `Too large. Max ${Math.round(maxBytes / 1048576)}MB at a time.` }]
        : [400, { error: "Multipart form data required" }];
    }
    result = addProjectDocuments(projectId, sent.files);
  }
  if (result.added.length) await broadcastProjectsChanged();
  return [200, { ...result, files: projectDocuments(projectId) }];
}

function uploadsNamed(body: Record<string, unknown> | null): Array<{ url: string; name: string }> | null {
  const uploads = body?.uploads;
  if (!Array.isArray(uploads) || uploads.length < 1 || uploads.length > MAX_UPLOADS_NAMED) return null;
  const isNamed = (u: unknown): u is { url: string; name: string } =>
    typeof u === "object" && u !== null && typeof (u as { url?: unknown }).url === "string" && typeof (u as { name?: unknown }).name === "string";
  return uploads.every(isNamed) ? uploads : null;
}

async function removeFile(projectId: string, encoded: string): Promise<Answer> {
  let name: string;
  try { name = decodeURIComponent(encoded); } catch { return [400, { error: "That is not a file's name." }]; }
  if (await removeProjectDocument(projectId, name)) await broadcastProjectsChanged();
  return [200, { files: projectDocuments(projectId) }];
}
