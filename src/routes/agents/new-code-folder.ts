// POST /api/code-folders/new: one new, empty folder inside the workspace, added
// as a code folder (agent-store/code-folder-project.ts), for a paired phone that
// browsed to the parent with GET /api/workspace/browse. The parent must be a
// folder that listing shows (routes/workspace-files.ts), so nothing here reaches
// outside the workspace or into a folder the phone was never shown.

import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import type { Project, ProjectStore } from "../../agent-store/index.js";
import { codeFolderProject } from "../../agent-store/code-folder-project.js";
import { workspacePath, workspaceRoot } from "../../config.js";
import { isSensitivePath } from "../../data-lineage/index.js";
import { createLogger } from "../../logger.js";
import { confineToDir } from "../../security/layer/file-access.js";
import { isUnlistedPath, listedWorkspaceFolder } from "../workspace-files.js";

const logger = createLogger("routes.agents.new-code-folder");

const MAX_FOLDER_NAME = 80;
/** Device names Windows keeps, with or without an extension, in every folder. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(\.|$)/i;
const CREDENTIAL_NAME = "That name is used for files that hold passwords or keys. Choose another name.";

/**
 * What is wrong with a folder name a person typed, as a sentence for them, or
 * null when it can be used exactly as typed. It refuses and never rewrites, and
 * allows spaces and any alphabet: session/start-linked-chat.ts `projectFolder`
 * is a different rule, for a name the model picks that becomes an /apps/ address.
 */
export function typedFolderNameProblem(name: string): string | null {
  if (!name) return "Type a name for the folder.";
  if (name.length > MAX_FOLDER_NAME) return `That name is too long. Use at most ${MAX_FOLDER_NAME} characters.`;
  if (/[<>:"/\\|?*]/.test(name)) return "A folder name can't contain any of these: < > : \" / \\ | ? *";
  if (/\p{Cc}/u.test(name)) return "That name has a hidden character in it. Type it again.";
  if (name.startsWith(".")) return "A folder name can't start with a dot.";
  if (/[. ]$/.test(name)) return "A folder name can't end with a dot or a space.";
  if (WINDOWS_DEVICE_NAME.test(name)) return "Windows keeps that name for itself. Choose another name.";
  if (name.toLowerCase() === "node_modules") return "That name is kept for installed packages. Choose another name.";
  if (isSensitivePath(name)) return CREDENTIAL_NAME;
  return null;
}

export type NewCodeFolderRefusal = {
  status: 400 | 404 | 409 | 500;
  /** Stable: the phone tells these apart from the bare 404 of a desktop without this route. */
  code: "invalid_name" | "parent_missing" | "name_exists" | "create_failed";
  error: string;
};

const invalidName = (error: string): NewCodeFolderRefusal => ({ status: 400, code: "invalid_name", error });
const PARENT_MISSING: NewCodeFolderRefusal = { status: 404, code: "parent_missing", error: "That location isn't available any more. Go back and choose another folder." };
const NAME_EXISTS: NewCodeFolderRefusal = { status: 409, code: "name_exists", error: "Something with that name is already there. Choose another name." };
const CREATE_FAILED: NewCodeFolderRefusal = { status: 500, code: "create_failed", error: "The computer couldn't create that folder. Try again, or choose another location." };

/** Make `<workspace>/<parent>/<name>` and add it as a code folder; on a refusal nothing is left behind. */
export async function makeNewCodeFolder(parent: unknown, typedName: unknown, store: ProjectStore): Promise<{ project: Project } | NewCodeFolderRefusal> {
  const name = typeof typedName === "string" ? typedName.trim() : "";
  const problem = typedFolderNameProblem(name);
  if (problem) return invalidName(problem);
  const parentFolder = typeof parent === "string" ? listedWorkspaceFolder(workspaceRoot(), parent) : null;
  if (!parentFolder) return PARENT_MISSING;
  if (isTaken(join(parentFolder, name))) return NAME_EXISTS;
  const path = parent ? `${parent}/${name}` : name;
  // The parent is good and nothing is there, so what is refused here is the name in that place.
  const folder = isUnlistedPath(name, path) ? null : confineToDir(workspaceRoot(), path);
  if (!folder) return invalidName(CREDENTIAL_NAME);
  try {
    mkdirSync(folder);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return NAME_EXISTS;
    if (code === "ENOENT" || code === "ENOTDIR") return PARENT_MISSING;
    logger.warn(`[new-code-folder] could not create ${folder}: ${(e as Error).message}`);
    return CREATE_FAILED;
  }
  try {
    // Named through the workspace path, as every other folder in it is, so adding it again finds this one.
    return { project: await codeFolderProject(workspacePath(path), store) };
  } catch (e) {
    logger.warn(`[new-code-folder] could not add ${folder}: ${(e as Error).message}`);
    // Only an empty folder is removed: something may have been put in it meanwhile.
    try { rmdirSync(folder); } catch (undo) { logger.warn(`[new-code-folder] ${folder} was left behind: ${(undo as Error).message}`); }
    return CREATE_FAILED;
  }
}

/** Whether anything is at `path`, a link included, wherever it points. */
function isTaken(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}
