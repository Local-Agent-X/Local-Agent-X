// Where a paired phone starts when it picks a folder to code in, so nobody has to
// know or type a path: the workspace alone, or, when the user lets it browse the
// whole computer, the folders people keep work in, then each drive. A place is
// listed only when the phone may open it (folder-reach.ts).

import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse } from "node:path";
import type { ProjectStore } from "../../agent-store/index.js";
import { workspacePath } from "../../config.js";
import { DESKTOP_ENV } from "../../desktop-contract/env.js";
import { userContentDirs } from "../../security/layer/file-access.js";
import { isLocalPath } from "../../security/layer/local-path.js";
import { realLocation, type FolderReach } from "./folder-reach.js";

export interface FolderPlace {
  name: string;
  path: string;
}

/** Most places taken from the code folders already added. */
const MAX_PROJECT_PLACES = 5;
/** Most folders the disk is asked about to find those, however many code folders there are. */
const MAX_PROJECT_PARENTS_ASKED = 20;

async function windowsDrives(): Promise<string[]> {
  const drives: string[] = [];
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    const root = `${letter}:\\`;
    // A network or substituted drive's real location is somewhere else, so only this computer's own stay.
    if ((await realLocation(root)) === root) drives.push(root);
  }
  return drives;
}

/** What this machine says about itself; a test puts its own in. */
export const machine = {
  home: (): string => homedir(),
  drives: async (): Promise<string[]> => (process.platform === "win32" ? windowsDrives() : ["/"]),
};

/**
 * Where a folder of the user's may be, likeliest first: for Documents where the
 * operating system says it is (only the desktop app can ask, and passes it on),
 * then the home folder, then the OneDrive copy Windows moves these folders into.
 */
function userFolderCandidates(name: "Desktop" | "Documents" | "Downloads"): string[] {
  const home = machine.home();
  const reported = name === "Documents" ? process.env[DESKTOP_ENV.DOCUMENTS_DIR] : undefined;
  return [...(reported ? [reported] : []), ...userContentDirs(home).filter((d) => basename(d) === name), join(home, "OneDrive", name)];
}

/** Where the code folders already added are, the last changed first. */
export function savedCodeFolders(store: ProjectStore): string[] {
  return store.list()
    .flatMap((p) => (p.codeFolder && p.workspace ? [{ at: p.updatedAt, folder: p.workspace }] : []))
    .sort((a, b) => b.at - a.at)
    .map(({ folder }) => (isAbsolute(folder) ? folder : workspacePath(folder)));
}

/** The folders the last changed code folders sit in, each once, the newest first. */
function projectParents(store: ProjectStore): string[] {
  return [...new Set(savedCodeFolders(store).map((folder) => dirname(folder)))].slice(0, MAX_PROJECT_PARENTS_ASKED);
}

/** The places in the order they are shown, each folder once, under its first name. */
class PlaceList {
  readonly places: FolderPlace[] = [];
  constructor(private readonly reach: FolderReach) {}

  /** Adds the first of `candidates` the phone may open; false when none was, or it is listed already. */
  async add(name: string | null, candidates: string[]): Promise<boolean> {
    for (const candidate of candidates) {
      const path = await this.openable(candidate);
      if (path === null) continue;
      if (this.places.some((p) => p.path === path)) return false;
      this.places.push({ name: this.unusedName(name ?? basename(path), path), path });
      return true;
    }
    return false;
  }

  /** Where `candidate` really is, as the listing spells it, when the phone may open it. */
  private async openable(candidate: string): Promise<string | null> {
    if (this.reach.inWorkspace(candidate)) return (await this.reach.folderAt(candidate))?.path ?? null;
    const real = isLocalPath(candidate) ? await realLocation(candidate) : null;
    return real === null ? null : (await this.reach.folderAt(real))?.path ?? null;
  }

  private unusedName(name: string, path: string): string {
    return this.places.some((p) => p.name === name) ? `${name} (${dirname(path)})` : name;
  }
}

/** Every place but the drives. */
export async function startingFolders(reach: FolderReach, store: ProjectStore): Promise<FolderPlace[]> {
  const list = new PlaceList(reach);
  await list.add("Workspace", [workspacePath()]);
  if (reach.scope === "workspace") return list.places;
  await list.add("Home", [machine.home()]);
  for (const name of ["Desktop", "Documents", "Downloads"] as const) await list.add(name, userFolderCandidates(name));
  let added = 0;
  for (const parent of projectParents(store)) {
    if (added === MAX_PROJECT_PLACES) break;
    // A drive is listed as itself, after these.
    if (parent !== parse(parent).root && await list.add(null, [parent])) added++;
  }
  return list.places;
}

/** The drives of this computer the phone may open. */
export async function driveFolders(reach: FolderReach): Promise<FolderPlace[]> {
  const places: FolderPlace[] = [];
  for (const root of await machine.drives()) {
    if (await reach.folderAt(root)) places.push({ name: root === "/" ? "Computer" : `${root.slice(0, 2)} drive`, path: root });
  }
  return places;
}
