// Which folders of this computer a paired phone may see and make folders in when
// it picks one to code in. The phone drives an agent that can already read the
// computer's files, so it gets no more than that agent does, and the user chooses
// whether it gets that much (the phoneFolderBrowsing setting): the workspace, by
// the rule its listing keeps (routes/workspace-files.ts), or any folder the File
// Access setting allows (evaluateFileAccess, the gate the agent's tools answer to).
// Read afresh for every request, so a change of either setting holds at once.
//
// What is left out, in both: a dot-folder, node_modules, a folder whose name is in
// the credential catalog, a link, and the app's own data folder. A folder of
// passwords under an ordinary name is listed like any other. Outside the workspace,
// on Windows, also what belongs to the system (system-folders.ts): Windows' own
// folder, ProgramData, Program Files, AppData, and the recycle bin and the like at
// the top of a drive. A folder left out can't be opened or made by its path either.
//
// Paths are compared by the name the disk gives them (onDiskPath), since one folder
// answers to several (an 8.3 short name, another casing).

import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { workspaceRoot } from "../../config.js";
import { getLaxDir } from "../../lax-data-dir.js";
import { evaluateFileAccess, isLocalPath, loadFileAccessMode, matchesSensitivePath } from "../../security/layer/index.js";
import { onDiskPath } from "../../security/layer/on-disk-name.js";
import { pathIsWithin } from "../../security/layer/path-within.js";
import { getSetting } from "../../settings.js";
import { isUnlistedPath, listedWorkspaceFolder } from "../workspace-files.js";
import { SystemFolders } from "./system-folders.js";

export type PhoneFolderScope = "workspace" | "computer";

/** A folder the phone may open. `rel` is where it is inside the workspace
 *  ("/"-separated, "" for the top), or null when it is outside. `real` is the
 *  folder the decision was made on, and the only one to list or write in: `path`
 *  is how it is shown and saved, and may lead elsewhere by the time it is read. */
export interface ReachableFolder {
  path: string;
  real: string;
  rel: string | null;
}

/** How long a disk gets to answer. A network drive that is gone can take far longer. */
const DISK_ANSWER_MS = 1500;

/** What a disk is being asked. */
interface Question {
  path: string;
  since: number;
  answer: Promise<string | null>;
}
/** The one question each disk is answering, by drive on Windows, from the moment it
 *  is asked. A question waiting on a dead drive holds one of the few threads every
 *  file call of the server shares, so a disk never holds more than one here. */
const asked = new Map<string, Question>();
const NO_ANSWER = Symbol("no answer");

function ask(disk: string, path: string): Question {
  const answer = realpath(path).catch(() => null).finally(() => asked.delete(disk));
  const question = { path, since: Date.now(), answer };
  asked.set(disk, question);
  return question;
}

/** The question's answer, or NO_ANSWER once `ms` have passed. */
async function answerWithin(question: Question, ms: number): Promise<string | null | typeof NO_ANSWER> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<typeof NO_ANSWER>((done) => { timer = setTimeout(() => done(NO_ANSWER), ms); });
  try {
    return await Promise.race([question.answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the user chose. Anything but a saved "computer" is the workspace. */
export function phoneFolderScope(): PhoneFolderScope {
  return getSetting("phoneFolderBrowsing") === "computer" ? "computer" : "workspace";
}

/** The real location of `path` (links followed, spelled as on disk), or null, also
 *  when its disk does not answer in time. Askers of one disk share its question
 *  when it is theirs and otherwise wait their turn, none longer than DISK_ANSWER_MS. */
export async function realLocation(path: string): Promise<string | null> {
  const disk = process.platform === "win32" ? parse(path).root.toUpperCase() : path;
  const giveUpAt = Date.now() + DISK_ANSWER_MS;
  for (;;) {
    const question = asked.get(disk) ?? ask(disk, path);
    const left = Math.min(giveUpAt, question.since + DISK_ANSWER_MS) - Date.now();
    const answer = left > 0 ? await answerWithin(question, left) : NO_ANSWER;
    if (answer === NO_ANSWER) return null;
    if (question.path === path) return answer;
  }
}

/** What one request may reach. */
export class FolderReach {
  readonly scope = phoneFolderScope();
  private readonly workspace = workspaceRoot();
  private readonly realWorkspace = onDiskPath(this.workspace);
  private readonly realDataDir = onDiskPath(getLaxDir());
  private readonly mode = loadFileAccessMode();
  private readonly system: SystemFolders;

  /** `savedFolders`: where the user's code folders are, which stay reachable inside a folder of the system's. */
  constructor(savedFolders: string[]) {
    this.system = new SystemFolders(this.realWorkspace, savedFolders);
  }

  /**
   * The folder at `path`, or null when it is refused, missing or no folder. The
   * path must be spelled as the listing spells it, so one that goes through a
   * link, "..", or a Windows short name is refused rather than followed. Only the
   * workspace's own path may differ in letter case, where Windows ignores it.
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
    const folder = listedWorkspaceFolder(this.workspace, rel);
    const real = folder === null ? null : onDiskPath(folder);
    return real !== null && pathIsWithin(this.realWorkspace, real) ? { path: join(this.workspace, rel), real, rel } : null;
  }

  /** Whether the listing of `folder` shows the folder `name` in it. */
  shows(folder: ReachableFolder, name: string): boolean {
    return !this.hidesName(folder, name) && this.childOf(folder, name, "read") !== null;
  }

  /** Whether `name` is left out of `folder`'s listing for what it is called and
   *  where it would be. Asks the disk nothing, so the answer is the same whether or
   *  not anything has that name. */
  hidesName(folder: ReachableFolder, name: string): boolean {
    const path = join(folder.real, name);
    if (isUnlistedPath(name, judgedPath(folder, name))) return true;
    if (matchesSensitivePath(process.platform === "win32" ? path.toLowerCase() : path) !== null) return true;
    return folder.rel === null && (this.isAppData(path) || this.system.hides(path));
  }

  /** Whether `name` in `folder` is left out because it is one of the system's own folders. */
  isSystemName(folder: ReachableFolder, name: string): boolean {
    return folder.rel === null && this.system.hides(join(folder.real, name));
  }

  /** Whether a new folder may be made in `folder`. */
  canCreateIn(folder: ReachableFolder): boolean {
    return this.newFolderPath(folder, "New folder") !== null;
  }

  /** Where a new folder `name` in `folder` goes on disk, or null when it may not be made. */
  newFolderPath(folder: ReachableFolder, name: string): string | null {
    return this.hidesName(folder, name) ? null : this.childOf(folder, name, "write");
  }

  private async computerFolder(path: string): Promise<ReachableFolder | null> {
    if (!isLocalPath(path) || hasUnlistedPart(path) || !this.system.opens(path)) return null;
    if ((await realLocation(path)) !== path) return null;
    // The workspace by its real location, when it is set up through a link: the
    // same folder, so it keeps the one spelling its code folders are saved under.
    if (pathIsWithin(this.realWorkspace, path)) return this.workspaceFolder(relative(this.realWorkspace, path).split(sep).join("/"));
    if (this.isAppData(path) || this.decide("read", path) === null) return null;
    try {
      return (await stat(path)).isDirectory() ? { path, real: path, rel: null } : null;
    } catch {
      return null;
    }
  }

  /** The app's own data folder holds keys, chats and sealed tests. It is hidden by
   *  its dot in the usual place, and by this wherever else it was put. */
  private isAppData(path: string): boolean {
    return pathIsWithin(this.realDataDir, path);
  }

  /** Where `name` in `folder` is on disk, or null when the file gate refuses it or it
   *  is not in the folder that was decided on: a folder swapped for a link since then
   *  leads out of it, so neither the workspace nor File Access can be left that way. */
  private childOf(folder: ReachableFolder, name: string, action: "read" | "write"): string | null {
    const path = join(folder.real, name);
    return this.decide(action, join(folder.path, name)) === path ? path : null;
  }

  /** The file gate's answer as the agent's own tools get it: the real path, or
   *  null for a refusal. No session, so no worktree's extra folders apply. */
  private decide(action: "read" | "write", path: string): string | null {
    const decision = evaluateFileAccess(this.workspace, this.mode, () => false, action, path);
    return decision.allowed && decision.canonicalPath ? onDiskPath(decision.canonicalPath) : null;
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
