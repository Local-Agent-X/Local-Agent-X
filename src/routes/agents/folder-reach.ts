// Which folders of this computer a paired phone may see and make folders in when
// it picks one to code in. The phone drives an agent that can already read the
// computer's files, so it gets no more than that agent does, and the user chooses
// whether it gets that much (the phoneFolderBrowsing setting): the workspace, by
// the rule its listing keeps (routes/workspace-files.ts), or any folder the File
// Access setting allows (evaluateFileAccess, the gate the agent's tools answer to).
// Read afresh for every request, so a change of either setting holds at once.

import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { workspaceRoot } from "../../config.js";
import { getLaxDir } from "../../lax-data-dir.js";
import { evaluateFileAccess, loadFileAccessMode, realpathDeep } from "../../security/layer/index.js";
import { pathIsWithin } from "../../security/layer/path-within.js";
import { getSetting } from "../../settings.js";
import { isUnlistedPath, listedWorkspaceFolder } from "../workspace-files.js";

export type PhoneFolderScope = "workspace" | "computer";

/** A folder the phone may open. `rel` is where it is inside the workspace
 *  ("/"-separated, "" for the top), or null when it is outside. */
export interface ReachableFolder {
  path: string;
  rel: string | null;
}

/** How long a disk gets to answer. A network drive that is gone can take far longer. */
const DISK_ANSWER_MS = 1500;
/** What has not answered yet, by drive on Windows. Each one waiting holds a thread
 *  the whole server shares, so it is not asked again until it has. */
const unanswered = new Set<string>();

/** What the user chose. Anything but a saved "computer" is the workspace. */
export function phoneFolderScope(): PhoneFolderScope {
  return getSetting("phoneFolderBrowsing") === "computer" ? "computer" : "workspace";
}

/** The real location of `path` (links followed, spelled as on disk), or null. */
export async function realLocation(path: string): Promise<string | null> {
  const disk = process.platform === "win32" ? parse(path).root.toUpperCase() : path;
  if (unanswered.has(disk)) return null;
  let timer: NodeJS.Timeout | undefined;
  const asked = realpath(path).catch(() => null);
  const late = new Promise<null>((done) => {
    timer = setTimeout(() => {
      unanswered.add(disk);
      void asked.then(() => unanswered.delete(disk));
      done(null);
    }, DISK_ANSWER_MS);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A full path on a drive of this computer. A network address is never opened:
 *  asking for one signs this computer in to whatever server it names. */
export function isLocalPath(path: string): boolean {
  if (path.includes("\x00") || !isAbsolute(path) || resolve(path) !== path) return false;
  return process.platform !== "win32" || /^[A-Z]:\\/i.test(path);
}

/** What one request may reach. */
export class FolderReach {
  readonly scope = phoneFolderScope();
  private readonly workspace = workspaceRoot();
  private readonly realWorkspace = realpathDeep(this.workspace);
  private readonly realDataDir = realpathDeep(resolve(getLaxDir()));
  private readonly mode = loadFileAccessMode();

  /**
   * The folder at `path`, or null when it is refused, missing or no folder. The
   * path must be spelled as the listing spells it, so one that goes through a
   * link, "..", or a Windows short name is refused rather than followed.
   */
  async folderAt(path: string): Promise<ReachableFolder | null> {
    if (!isAbsolute(path) || path.includes("\x00") || resolve(path) !== path) return null;
    if (this.inWorkspace(path)) return this.workspaceFolder(relative(this.workspace, path).split(sep).join("/"));
    return this.scope === "computer" ? this.computerFolder(path) : null;
  }

  /** Whether `path` is spelled as a place in the workspace. */
  inWorkspace(path: string): boolean {
    return pathIsWithin(this.workspace, path);
  }

  /** The workspace folder a relative path of its listing names. */
  workspaceFolder(rel: string): ReachableFolder | null {
    return listedWorkspaceFolder(this.workspace, rel) === null ? null : { path: join(this.workspace, rel), rel };
  }

  /** Whether the listing of `folder` shows the folder `name` in it. */
  shows(folder: ReachableFolder, name: string): boolean {
    if (isUnlistedPath(name, judgedPath(folder, name))) return false;
    const path = join(folder.path, name);
    return (folder.rel !== null || !this.isAppData(path)) && this.decide("read", path) !== null;
  }

  /** Whether a new folder may be made in `folder`. */
  canCreateIn(folder: ReachableFolder): boolean {
    return this.newFolderPath(folder, "New folder") !== null;
  }

  /** Where a new folder `name` in `folder` goes on disk, or null when it may not be made. */
  newFolderPath(folder: ReachableFolder, name: string): string | null {
    if (isUnlistedPath(name, judgedPath(folder, name))) return null;
    const real = this.decide("write", join(folder.path, name));
    if (real === null) return null;
    return folder.rel === null || pathIsWithin(this.realWorkspace, real) ? real : null;
  }

  private async computerFolder(path: string): Promise<ReachableFolder | null> {
    if (!isLocalPath(path) || hasUnlistedPart(path)) return null;
    if ((await realLocation(path)) !== path) return null;
    // The workspace by its real location, when it is set up through a link: the
    // same folder, so it keeps the one spelling its code folders are saved under.
    if (pathIsWithin(this.realWorkspace, path)) return this.workspaceFolder(relative(this.realWorkspace, path).split(sep).join("/"));
    if (this.isAppData(path) || this.decide("read", path) === null) return null;
    try {
      return (await stat(path)).isDirectory() ? { path, rel: null } : null;
    } catch {
      return null;
    }
  }

  /** The app's own data folder holds keys, chats and sealed tests. It is hidden by
   *  its dot in the usual place, and by this wherever else it was put. */
  private isAppData(path: string): boolean {
    return pathIsWithin(this.realDataDir, path);
  }

  /** The file gate's answer as the agent's own tools get it: the real path, or
   *  null for a refusal. No session, so no worktree's extra folders apply. */
  private decide(action: "read" | "write", path: string): string | null {
    const decision = evaluateFileAccess(this.workspace, this.mode, () => false, action, path);
    return decision.allowed ? decision.canonicalPath ?? null : null;
  }
}

/** The path a name is judged by: inside the workspace from its top, so where the workspace is kept hides nothing in it. */
function judgedPath(folder: ReachableFolder, name: string): string {
  if (folder.rel === null) return join(folder.path, name);
  return folder.rel ? `${folder.rel}/${name}` : name;
}

/** Whether a listing on the way down to `path` would have left a part of it out. */
function hasUnlistedPart(path: string): boolean {
  const { root } = parse(path);
  let at = root;
  return path.slice(root.length).split(sep).filter(Boolean).some((name) => {
    at = join(at, name);
    return isUnlistedPath(name, at);
  });
}
