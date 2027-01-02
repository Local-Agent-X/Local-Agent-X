// A chat project's documents folder from the sidebar: list what is in it and
// add files to it ("Add files").

import { broadcastProjectsChanged } from "../../agent-store/code-folder-project.js";
import { projectDocsDir } from "../../memory/project-docs/folders.js";
import type { RouteHandler } from "../../server-context.js";
import { jsonResponse } from "../../server-utils.js";
import { addProjectDocuments, multipartFiles, projectFolderListing } from "./project-documents.js";

const FILES_PATH = /^\/api\/projects\/(proj-[A-Za-z0-9_-]+)\/files$/;

export const handleProjectFileRoutes: RouteHandler = async (method, url, req, res, ctx) => {
  const match = FILES_PATH.exec(url.pathname);
  if (!match || (method !== "GET" && method !== "POST")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const project = ctx.projectStore.get(match[1]);
  if (!project || project.codeFolder) { json(404, { error: "Project not found" }); return true; }
  const dir = projectDocsDir(project.id);

  if (method === "GET") { json(200, { folder: dir, files: projectFolderListing(project.id) }); return true; }

  const sent = await multipartFiles(req, ctx.config.maxUploadBytes);
  if ("problem" in sent) {
    if (sent.problem === "not_multipart") { json(400, { error: "Multipart form data required" }); return true; }
    json(413, { error: `Too large. Max ${Math.round(ctx.config.maxUploadBytes / 1048576)}MB per upload.` });
    req.destroy();
    return true;
  }
  const { added, refused } = addProjectDocuments(project.id, sent.files);
  if (added.length) await broadcastProjectsChanged();
  json(added.length || !refused.length ? 200 : 400, {
    folder: dir,
    added,
    refused,
    ...(refused.length ? { error: "Only documents can be added: PDF, Word, PowerPoint, text, Markdown, CSV, JSON, YAML, XML or HTML. Files named as holding keys or passwords are left out." } : {}),
  });
  return true;
};
