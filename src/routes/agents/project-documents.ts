// A chat project's own documents folder, for the two routes that change it:
// the sidebar's "Add files" (project-files.ts) and the project's page
// (project-page.ts). The project-docs index watches the folder, so what is
// added or removed here is searchable, or gone, a moment later.

import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { extname, join } from "node:path";
import { uploadsDir, workspaceRoot } from "../../config.js";
import { projectDocsDir, projectDocsFolders } from "../../memory/project-docs/folders.js";
import { isDocumentFile } from "../../memory/project-docs/extract.js";
import { moveToTrash } from "../../safe-delete.js";
import { parseMultipart } from "../../server-utils.js";
import { browseWorkspaceFolder, isUnlistedPath } from "../workspace-files.js";

export interface ProjectDocument { name: string; size: number; addedAt: number }

/** What an add did: the names files were kept under, and those refused. */
export interface DocumentsAdded { added: string[]; refused: string[] }

/** The name as the user gave it, made safe to write on any OS: no folders,
 *  no characters Windows refuses, never hidden. */
export function safeDocName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/^[.\s]+/, "").replace(/[.\s]+$/, "").slice(0, 180);
  return cleaned || "document";
}

/** `name`, or `name (2).ext`, `name (3).ext`... when a file already has it. */
function freeName(dir: string, name: string): string {
  if (!existsSync(join(dir, name))) return name;
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 2; ; n++) {
    const candidate = `${stem} (${n})${ext}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
}

/** The project's folder, made when it is not there yet. */
function ownFolder(projectId: string): string {
  projectDocsFolders({ id: projectId });
  return projectDocsDir(projectId);
}

/** What is in the folder, subfolders named with a slash after them. */
export function projectFolderListing(projectId: string): Array<{ name: string; size: number }> {
  return listed(projectId).map((e) => ({ name: e.kind === "dir" ? `${e.name}/` : e.name, size: e.size }));
}

/** The files of the folder itself, by name. */
export function projectDocuments(projectId: string): ProjectDocument[] {
  const dir = ownFolder(projectId);
  const files: ProjectDocument[] = [];
  for (const entry of listed(projectId)) {
    if (entry.kind !== "file") continue;
    let born = 0;
    try { born = statSync(join(dir, entry.name)).birthtimeMs; } catch { continue; /* gone since it was listed */ }
    // Some file systems keep no creation time.
    files.push({ name: entry.name, size: entry.size, addedAt: Math.round(born || entry.mtime) });
  }
  return files;
}

function listed(projectId: string): NonNullable<ReturnType<typeof browseWorkspaceFolder>>["entries"] {
  ownFolder(projectId);
  return browseWorkspaceFolder(workspaceRoot(), join("projects", projectId))?.entries ?? [];
}

/** The files of a multipart body, or why it is not one that can be taken. */
export async function multipartFiles(req: IncomingMessage, maxBytes: number): Promise<{ files: Array<{ name: string; data: Buffer }> } | { problem: "too_large" | "not_multipart" }> {
  const chunks: Buffer[] = [];
  let total = 0;
  // Left open when it is too large: the answer goes out on the same connection.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    total += (chunk as Buffer).length;
    if (total > maxBytes) return { problem: "too_large" };
    chunks.push(chunk as Buffer);
  }
  const boundary = /boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/.exec(req.headers["content-type"] || "");
  if (!boundary) return { problem: "not_multipart" };
  const parts = parseMultipart(Buffer.concat(chunks), boundary[1] || boundary[2]);
  return { files: parts.flatMap((p) => (p.filename ? [{ name: p.filename, data: p.data }] : [])) };
}

/** May a file of this name go in the folder: a document, and one the folder's
 *  own listing shows, which leaves out names that hold credentials. */
function isTaken(projectId: string, name: string): boolean {
  return isDocumentFile(name) && !isUnlistedPath(name, `projects/${projectId}/${name}`);
}

/** Keep each document in the project's folder, one whose name is taken under a
 *  numbered one. What can't go in is refused by the name it came with. */
export function addProjectDocuments(projectId: string, files: ReadonlyArray<{ name: string; data: Buffer }>): DocumentsAdded {
  const dir = ownFolder(projectId);
  const added: string[] = [];
  const refused: string[] = [];
  for (const file of files) {
    const name = safeDocName(file.name);
    if (!isTaken(projectId, name)) { refused.push(file.name); continue; }
    const finalName = freeName(dir, name);
    writeFileSync(join(dir, finalName), file.data);
    added.push(finalName);
  }
  return { added, refused };
}

/** A plain file of the uploads folder, by the address /api/upload/parts gave
 *  for it; null for anything else, a link included. */
function uploadedFile(url: string): string | null {
  const name = /^\/uploads\/([A-Za-z0-9_-][A-Za-z0-9._-]*)$/.exec(url)?.[1];
  if (!name) return null;
  try {
    const dir = realpathSync(uploadsDir());
    const path = join(dir, name);
    const stat = lstatSync(path);
    // One more name than its own is a file from elsewhere linked in (util/leave-bytes.ts).
    return stat.isFile() && stat.nlink === 1 && realpathSync(path) === path ? path : null;
  } catch { return null; /* not there */ }
}

/** The file of the project's folder that already holds these bytes. */
function heldAs(projectId: string, data: Buffer): string | undefined {
  const dir = projectDocsDir(projectId);
  return projectDocuments(projectId).find((f) => f.size === data.length && readFileSync(join(dir, f.name)).equals(data))?.name;
}

/** Copy in files the phone uploaded (server/upload-parts.ts). One the folder
 *  already holds is not added again and is answered with the name it has: the
 *  phone asks again when an answer was lost. Null when none of them is there. */
export function addUploadedDocuments(projectId: string, uploads: ReadonlyArray<{ url: string; name: string }>): DocumentsAdded | null {
  const added = new Set<string>();
  const refused: string[] = [];
  let missing = 0;
  for (const { url, name } of uploads) {
    const path = uploadedFile(url);
    if (!path) { missing += 1; refused.push(name); continue; }
    if (!isTaken(projectId, safeDocName(name))) { refused.push(name); continue; }
    const data = readFileSync(path);
    const held = heldAs(projectId, data);
    added.add(held ?? addProjectDocuments(projectId, [{ name, data }]).added[0]);
  }
  return missing === uploads.length ? null : { added: [...added], refused };
}

/** Move one of the folder's files to the app's trash. Only a name the folder
 *  lists is touched, so none can lead out of it; one already gone is fine. */
export async function removeProjectDocument(projectId: string, name: string): Promise<boolean> {
  if (!projectDocuments(projectId).some((f) => f.name === name)) return false;
  await moveToTrash(join(projectDocsDir(projectId), name), "removed from a project", { appTrashOnly: true });
  return true;
}
