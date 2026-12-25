/**
 * The folders the harness makes for a run, and taking them away again.
 *
 * A run is given a place to work (agent-workspace.ts). Three kinds of folder
 * were made for that and never removed: a `work_dir` name that did not exist
 * yet, a reader's scratch, and the mirror of a plain folder (folder-repo.ts).
 * By 2026-12-25 a campaign's workers had left 59 empty folders in the user's
 * workspace, 3.6 GB of reader scratch in the temp directory and 62 mirrors.
 *
 * Two rules, wherever on disk the folder is:
 *
 *  - A run's own scratch is the harness's, so it is kept out of the folders
 *    the user works in: it lives in the temp directory. Left empty it goes
 *    when the run ends; with files in it, a week later.
 *
 *  - A folder made where the user works is on record here from the moment it
 *    is made. When no run is using it and nothing is in it, it is removed,
 *    with the empty folders made above it. Once something is in it, it is the
 *    user's and the record is dropped. A run that never ended (the app
 *    stopped) leaves its record, and the next pass settles it.
 *
 * Nothing here removes a folder the harness did not make.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { getLaxDir } from "../lax-data-dir.js";
import { atomicWriteFileSync, ensureDirFor } from "../util/json-store.js";
import { pruneOrphanMirrors } from "./folder-repo.js";

/** How long what a finished run left is kept before a pass removes it. */
export const LEFTOVER_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

const SCRATCH_PARENTS = { reader: "lax-reader-scratch", run: "lax-run-scratch" } as const;

/** A run's own scratch folder: a reader's (it changes nothing in the repo it
 *  reads), or the folder of a run that was given none. */
export function scratchFolderFor(kind: keyof typeof SCRATCH_PARENTS, id: string): string {
  return join(tmpdir(), SCRATCH_PARENTS[kind], id);
}

/** Remove a scratch folder its run left empty. One with files in it stays for
 *  the week `sweepRunLeftovers` gives it. */
export function dropEmptyScratch(path: string): void {
  try { if (readdirSync(path).length === 0) rmdirSync(path); } catch { /* already gone, or in use: the pass removes it */ }
}

const recordFile = (): string => join(getLaxDir(), "agency", "made-folders.json");
const key = (path: string): string => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));

function onRecord(): string[] {
  try {
    const stored: unknown = JSON.parse(readFileSync(recordFile(), "utf-8"));
    return Array.isArray(stored) ? stored.filter((p): p is string => typeof p === "string") : [];
  } catch { return []; }
}

function writeRecord(paths: string[]): void {
  const file = recordFile();
  ensureDirFor(file);
  atomicWriteFileSync(file, JSON.stringify(paths));
}

/** `mkdir -p`, with every folder it had to make put on record. */
export function makeRunFolder(path: string): void {
  const missing: string[] = [];
  for (let dir = resolve(path); !existsSync(dir) && dirname(dir) !== dir; dir = dirname(dir)) missing.push(dir);
  mkdirSync(path, { recursive: true });
  if (missing.length === 0) return;
  const known = new Set(onRecord().map(key));
  const made = missing.map((dir) => realpathSync.native(dir)).filter((dir) => !known.has(key(dir)));
  writeRecord([...onRecord(), ...made]);
}

/** The runs working in each folder on record, in this process. */
const holders = new Map<string, Set<string>>();

/** A run starts working in `path`. It counts only for a folder on record: one
 *  the harness made, for this run or for an earlier one still using it. */
export function holdRunFolder(runId: string, path: string): void {
  let real: string;
  try { real = key(realpathSync.native(path)); } catch { return; }
  if (!onRecord().some((p) => key(p) === real)) return;
  const runs = holders.get(real) ?? new Set<string>();
  runs.add(runId);
  holders.set(real, runs);
}

/** The run is over: the folders on record that no run is using are settled. */
export function releaseRunFolders(runId: string): void {
  let freed = false;
  for (const [folder, runs] of holders) {
    if (runs.delete(runId) && runs.size === 0) { holders.delete(folder); freed = true; }
  }
  if (freed) settleRecord();
}

/**
 * Settle every folder on record that no run is using; returns how many were
 * removed. Deepest first, so a folder emptied by removing the one inside it
 * goes in the same pass. A folder holding only folders still on record waits
 * with them.
 */
function settleRecord(): number {
  const record = onRecord();
  if (record.length === 0) return 0;
  const waiting = new Set<string>();
  let removed = 0;
  for (const path of [...record].sort((a, b) => b.length - a.length)) {
    if (holders.has(key(path))) { waiting.add(key(path)); continue; }
    let inside: string[];
    try { inside = readdirSync(path); } catch { continue; } // gone: nothing to remember
    if (inside.length === 0) {
      try { rmdirSync(path); removed++; } catch { waiting.add(key(path)); } // in use: the next pass tries again
    } else if (inside.every((name) => waiting.has(key(join(path, name))))) {
      waiting.add(key(path));
    }
  }
  writeRecord(record.filter((path) => waiting.has(key(path))));
  return removed;
}

/** Remove the scratch folders under `parent` nothing has touched since `before`. */
async function dropOldScratch(parent: string, before: number): Promise<number> {
  let names: string[];
  try { names = await readdir(parent); } catch { return 0; }
  let dropped = 0;
  for (const name of names) {
    const path = join(parent, name);
    try {
      const at = await stat(path);
      if (Math.max(at.birthtimeMs, at.mtimeMs) >= before) continue;
      await rm(path, { recursive: true, force: true });
      dropped++;
    } catch { /* a file in it is still open: the next pass tries again */ }
  }
  return dropped;
}

export interface RunLeftovers { folders: number; scratch: number; mirrors: number }

/**
 * One pass over what earlier runs left behind: the folders on record that no
 * run is using, scratch folders older than a week, and the mirrors of folders
 * that are gone. Returns how many of each were removed. `scratchBase` is where
 * the scratch folders are (the temp directory).
 */
export async function sweepRunLeftovers(now = Date.now(), scratchBase = tmpdir()): Promise<RunLeftovers> {
  const before = now - LEFTOVER_KEPT_MS;
  const folders = settleRecord();
  let scratch = 0;
  for (const parent of Object.values(SCRATCH_PARENTS)) scratch += await dropOldScratch(join(scratchBase, parent), before);
  return { folders, scratch, mirrors: await pruneOrphanMirrors(before) };
}
