/**
 * A file outside the workspace that a device may open: a photo in Pictures, a PDF
 * in Downloads, named in a reply. Served at /local-files/<the full path, encoded>
 * to the operator (the phone, whose tunnel adds the operator token).
 *
 * The device reaches what the agent may read, no more (owner's call, 2026-11-26:
 * the agent can already read and move these files, so a phone that drives it
 * gains nothing from a narrower door). One rule, here:
 *   - the file gate the agent's own tools answer to (evaluateFileAccess, "read",
 *     under the user's File Access setting), so the phone's reach moves with it;
 *   - never the app's own data folder (owner's call, 2026-12-26): the agent may
 *     read there, but config.json holds the operator token, and tokens.json,
 *     the saved chats and the agents' notes are the app's, not the user's files.
 *     Decided on the file reached, so a link or a short name changes nothing.
 *     What is served from there is the user's own: the workspace where it is
 *     kept inside, and SERVED_DATA_FOLDERS. The refusal is the answer a missing
 *     file gets, so it says nothing about what is there;
 *   - never a credential file (isSensitivePath), as /files refuses one;
 *   - only a document, picture, media file or zip: the address is on the UI's own
 *     origin, so nothing that runs there (a page, an SVG, a script) is served;
 *   - an existing file on this computer. Asked last: a file a rule refuses is
 *     refused the same way whether or not it exists.
 * The resolver that names these in a reply (workspace/named-files.ts) and the
 * phone's path allowlist (broker-transport/device-paths.ts) read the same rule.
 */
import { statSync } from "node:fs";
import { sendFileOrRange } from "./byte-range.js";
import { basename, isAbsolute } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { jsonResponse } from "../server-utils.js";
import { uploadsDir, workspaceRoot } from "../config.js";
import { WORKTREE_BASE } from "../agency/worktree-core.js";
import { isSensitivePath } from "../data-lineage/index.js";
import { confineToDir, evaluateFileAccess, isAppPrivateData, isLocalPath, loadFileAccessMode } from "../security/layer/index.js";
import { onDiskPath } from "../security/layer/on-disk-name.js";

export const LOCAL_FILES_PREFIX = "/local-files/";

/** What may be served, and how: shown in place (inline) or downloaded. */
const LOCAL_FILE_TYPES: Record<string, { type: string; inline: boolean }> = {
  png: { type: "image/png", inline: true }, jpg: { type: "image/jpeg", inline: true }, jpeg: { type: "image/jpeg", inline: true },
  gif: { type: "image/gif", inline: true }, webp: { type: "image/webp", inline: true },
  mp4: { type: "video/mp4", inline: true }, webm: { type: "video/webm", inline: true },
  mp3: { type: "audio/mpeg", inline: true }, wav: { type: "audio/wav", inline: true }, m4a: { type: "audio/mp4", inline: true }, ogg: { type: "audio/ogg", inline: true },
  pdf: { type: "application/pdf", inline: true }, txt: { type: "text/plain", inline: true }, md: { type: "text/plain", inline: true },
  csv: { type: "text/csv", inline: true }, json: { type: "application/json", inline: true },
  docx: { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", inline: false }, doc: { type: "application/msword", inline: false },
  xlsx: { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", inline: false }, xls: { type: "application/vnd.ms-excel", inline: false },
  pptx: { type: "application/vnd.openxmlformats-officedocument.presentationml.presentation", inline: false }, ppt: { type: "application/vnd.ms-powerpoint", inline: false },
  rtf: { type: "application/rtf", inline: false }, zip: { type: "application/zip", inline: false },
};

/** The data dir's folders that hold the user's own files, which a reply names by
 *  their full path: attachments and the agent's screenshots (uploads), and the
 *  copies of a project code sessions work in, kept there by an instance on a data
 *  dir of its own. */
const SERVED_DATA_FOLDERS = (): string[] => [uploadsDir(), WORKTREE_BASE];

const extOf = (path: string): string => (basename(path).split(".").pop() ?? "").toLowerCase();

/** The address a device fetches a local file at. */
export function localFilesAddress(absPath: string): string {
  return LOCAL_FILES_PREFIX + encodeURIComponent(absPath);
}

const MISSING = "no such file";

/** Why a device may not open `absPath`, or null when it may. */
export function localFileRefusal(absPath: string): string | null {
  const answer = localFile(absPath);
  return "refused" in answer ? answer.refused : null;
}

/** The file on disk `absPath` reaches, when a device may open it, or why not. */
function localFile(absPath: string): { real: string } | { refused: string } {
  const spelling = spellingRefusal(absPath);
  if (spelling !== null) return { refused: spelling };
  const real = onDiskPath(absPath);
  if (isAppPrivateData(real) && !SERVED_DATA_FOLDERS().some((folder) => confineToDir(folder, real) !== null)) return { refused: MISSING };
  // A link named x.png that resolves to a key file or a page is held to the rule too.
  if (!(extOf(real) in LOCAL_FILE_TYPES) || isSensitivePath(real)) return { refused: "not a document, picture or media file" };
  const gate = evaluateFileAccess(workspaceRoot(), loadFileAccessMode(), () => false, "read", real);
  if (!gate.allowed) return { refused: gate.reason };
  try {
    return statSync(real).isFile() ? { real } : { refused: "not a file" };
  } catch { return { refused: MISSING }; }
}

/** What refuses a path as written, before the disk is asked anything. */
function spellingRefusal(absPath: string): string | null {
  if (!isAbsolute(absPath) || absPath.includes("\x00")) return "not a full path";
  // Before the first file call: asking for a path on another machine contacts it.
  if (!isLocalPath(absPath)) return "not on this computer";
  if (!(extOf(absPath) in LOCAL_FILE_TYPES)) return "not a document, picture or media file";
  return isSensitivePath(absPath) ? "a credential file" : null;
}

/** GET /local-files/<encoded path>, after the caller checked the operator. */
export function serveLocalFile(url: URL, req: IncomingMessage, res: ServerResponse): void {
  let absPath: string;
  try { absPath = decodeURIComponent(url.pathname.slice(LOCAL_FILES_PREFIX.length)); } catch {
    jsonResponse(res, 400, { error: "Malformed path" }, req);
    return;
  }
  const file = localFile(absPath);
  if ("refused" in file) {
    jsonResponse(res, file.refused === MISSING ? 404 : 403, { error: `Not served: ${file.refused}` }, req);
    return;
  }
  const served = LOCAL_FILE_TYPES[extOf(absPath)];
  const headers: Record<string, string> = { "Content-Type": served.type, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-cache" };
  if (!served.inline) headers["Content-Disposition"] = `attachment; filename="${basename(absPath).replace(/["\\\r\n]/g, "_")}"`;
  // A video plays in pieces as it arrives (byte-range.ts).
  sendFileOrRange(req, res, file.real, headers);
}
