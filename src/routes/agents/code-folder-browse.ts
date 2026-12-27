// GET /api/code-folders/browse: the folder picker of a paired phone. Without a
// path it answers where to start (code-folder-places.ts); with one, the folders in
// that folder. Only names and paths of folders leave, never a file, and nothing
// folder-reach.ts refuses: a refused folder in a listing is left out, and a refused
// path answers as a missing one does, so the answer never says which it was.

import { opendir } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { setImmediate as nextTick } from "node:timers/promises";
import type { ProjectStore } from "../../agent-store/index.js";
import { codeSessionFolder } from "../../session/project-folder.js";
import { BROWSE_MAX_ENTRIES, byName } from "../workspace-files.js";
import { driveFolders, savedCodeFolders, startingFolders, type FolderPlace } from "./code-folder-places.js";
import { FolderReach, type PhoneFolderScope, type ReachableFolder } from "./folder-reach.js";

/** Most names read from one folder, files included, before the listing says it was cut. */
const MAX_NAMES_READ = 50_000;
/** Most folders taken from one folder to be put in order: sorting holds up everything else the server does. */
const MAX_FOLDERS_SORTED = 5_000;
/** One collator for every comparison: localeCompare makes its own each time, which took 2 s for 50,000 names. */
const IGNORING_CASE = new Intl.Collator(undefined, { sensitivity: "base" });
/** Folders judged between two chances for the server's other work. */
const JUDGED_AT_ONCE = 50;

interface CodeFolderPlaces {
  scope: PhoneFolderScope;
  places: FolderPlace[];
  /** The user can let the phone browse the whole computer, in the desktop's Security settings. */
  moreAvailable?: true;
}

interface CodeFolderListing {
  scope: PhoneFolderScope;
  path: string;
  /** The folder above, or null at the top of a place or where the one above may not be opened. */
  parent: string | null;
  entries: FolderPlace[];
  truncated?: true;
  /** Whether this folder itself can be added as a code folder. */
  canUse: boolean;
  /** Whether a new folder can be made in it. */
  canCreate: boolean;
}

type CodeFolderBrowseAnswer =
  | { status: 200; body: CodeFolderPlaces | CodeFolderListing }
  | { status: 404; body: { error: string; code: "not_available" } };

const NOT_AVAILABLE: CodeFolderBrowseAnswer = { status: 404, body: { error: "That folder isn't available. Go back and choose another one.", code: "not_available" } };

export async function browseCodeFolders(path: string, store: ProjectStore): Promise<CodeFolderBrowseAnswer> {
  const reach = new FolderReach(savedCodeFolders(store));
  const { scope } = reach;
  if (!path) {
    const places = await startingFolders(reach, store);
    if (scope === "workspace") return { status: 200, body: { scope, places, moreAvailable: true } };
    const drives = (await driveFolders(reach)).filter((d) => !places.some((p) => p.path === d.path));
    return { status: 200, body: { scope, places: [...places, ...drives] } };
  }
  const folder = await reach.folderAt(path);
  const names = folder && await folderNames(folder.real);
  if (!folder || !names) return NOT_AVAILABLE;
  const shown = await shownFolders(reach, folder, names.folders);
  return {
    status: 200,
    body: {
      scope,
      path: folder.path,
      parent: await parentOf(reach, folder, store),
      entries: shown.entries,
      ...(names.cut || shown.cut ? { truncated: true as const } : {}),
      canUse: codeSessionFolder(folder.path) !== undefined,
      canCreate: reach.canCreateIn(folder),
    },
  };
}

/** The real folders directly in `path`, by name whatever the case; a link is not one. Null when it can't be read. */
async function folderNames(path: string): Promise<{ folders: string[]; cut: boolean } | null> {
  const folders: string[] = [];
  let read = 0;
  let cut = false;
  try {
    for await (const entry of await opendir(path, { bufferSize: 256 })) {
      cut = ++read > MAX_NAMES_READ || (entry.isDirectory() && folders.length === MAX_FOLDERS_SORTED);
      if (cut) break;
      if (entry.isDirectory()) folders.push(entry.name);
    }
  } catch {
    return null;
  }
  folders.sort((a, b) => IGNORING_CASE.compare(a, b) || byName(a, b));
  return { folders, cut };
}

async function shownFolders(reach: FolderReach, folder: ReachableFolder, names: string[]): Promise<{ entries: FolderPlace[]; cut: boolean }> {
  const entries: FolderPlace[] = [];
  for (const [i, name] of names.entries()) {
    if (i > 0 && i % JUDGED_AT_ONCE === 0) await nextTick();
    if (!reach.shows(folder, name)) continue;
    if (entries.length === BROWSE_MAX_ENTRIES) return { entries, cut: true };
    entries.push({ name, path: join(folder.path, name) });
  }
  return { entries, cut: false };
}

async function parentOf(reach: FolderReach, folder: ReachableFolder, store: ProjectStore): Promise<string | null> {
  if (folder.rel === "" || folder.path === parse(folder.path).root) return null;
  if ((await startingFolders(reach, store)).some((p) => p.path === folder.path)) return null;
  return (await reach.folderAt(dirname(folder.path)))?.path ?? null;
}
