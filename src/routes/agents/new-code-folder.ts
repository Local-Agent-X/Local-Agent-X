// POST /api/code-folders/new: one new, empty folder, added as a code folder
// (agent-store/code-folder-project.ts), for a paired phone that browsed to the
// parent: with GET /api/code-folders/browse (an absolute path) or with GET
// /api/workspace/browse (a path inside the workspace). The parent must be a folder
// that listing shows, and one the File Access setting lets a file be written in
// (folder-reach.ts), so nothing here reaches further than the phone may browse.

import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Project, ProjectStore } from "../../agent-store/index.js";
import { codeFolderProject } from "../../agent-store/code-folder-project.js";
import { isSensitivePath } from "../../data-lineage/index.js";
import { createLogger } from "../../logger.js";
import { savedCodeFolders } from "./code-folder-places.js";
import { FolderReach } from "./folder-reach.js";

const logger = createLogger("routes.agents.new-code-folder");

const MAX_FOLDER_NAME = 80;
/** Characters a person can't see or tell from a plain space: every space but the
 *  ASCII one, controls, zero-width and text-direction marks, half a character. The
 *  emoji style mark (U+FE0F) is let through: phones put it after ordinary emoji. */
const HIDDEN_CHARACTER = /(?![ \uFE0F])[\p{Cc}\p{Cf}\p{Cs}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;
/** How Windows spells its second, 8.3 name for a file (`SSH~1` for `.ssh`). */
const SHORT_NAME = /~\d+(\.|$)/;
/** Device names Windows keeps, with or without an extension, in every folder. */
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(\.|$)/i;
const WINDOWS_NAME = "Windows keeps that name for itself. Choose another name.";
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
  if (HIDDEN_CHARACTER.test(name)) return "That name has a hidden character in it. Type it again.";
  if (name.startsWith(".")) return "A folder name can't start with a dot.";
  if (/[. ]$/.test(name)) return "A folder name can't end with a dot or a space.";
  if (SHORT_NAME.test(name)) return "A folder name can't end with ~ and a number. Windows makes up names like that for other folders.";
  if (WINDOWS_DEVICE_NAME.test(name)) return WINDOWS_NAME;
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

/**
 * Make the folder `name` in `parent` and add it as a code folder; on a refusal
 * nothing is left behind. The name is judged before the disk is asked whether it is
 * taken: "already there" for a name the listing hides would say that it exists.
 */
export async function makeNewCodeFolder(parent: unknown, typedName: unknown, store: ProjectStore): Promise<{ project: Project } | NewCodeFolderRefusal> {
  const name = typeof typedName === "string" ? typedName.replace(/^[ \t]+|[ \t]+$/g, "") : "";
  const problem = typedFolderNameProblem(name);
  if (problem) return invalidName(problem);
  const reach = new FolderReach(savedCodeFolders(store));
  const into = typeof parent !== "string" ? null : isAbsolute(parent) ? await reach.folderAt(parent) : reach.workspaceFolder(parent);
  if (!into || !reach.canCreateIn(into)) return PARENT_MISSING;
  if (reach.hidesName(into, name)) return invalidName(reach.isSystemName(into, name) ? WINDOWS_NAME : CREDENTIAL_NAME);
  // Spelled as the listing spells it, not by its real location, so adding it again finds this one.
  const path = join(into.path, name);
  if (isTaken(join(into.real, name))) return NAME_EXISTS;
  const folder = reach.newFolderPath(into, name);
  if (!folder) return PARENT_MISSING;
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
    return { project: await codeFolderProject(path, store) };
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
