/**
 * A code worker on a folder that is not a git repo. It used to edit the real
 * folder with no gate, no review and no undo (worker parity audit, gap 15).
 * Now the folder is mirrored into a repo of LAX's own, kept outside it (no
 * `.git` ever lands in the user's folder, and nobody is asked), and the
 * worker gets a worktree of that repo like any other. Its branch goes through
 * the same review and tests-against-base, merges into the mirror, and the
 * files it changed are copied back into the folder.
 *
 * Work no check could settle (a folder with no tests, most of them) lands
 * all the same, with a note saying no test checked it: the owner's call
 * (2026-12-14), as a Claude Code worker's edits to a folder stand. Work a
 * check faulted stays on its branch in the mirror.
 *
 * Copying back never overwrites the owner's own edits. A file the worker
 * changed that is neither what its merge found there nor what the merge made
 * of it means the owner changed it meanwhile: nothing is copied, and the work
 * stays in the mirror.
 *
 * What is copied is what the worker's own merge added, never everything the
 * mirror gained since the worker started. Several workers share one mirror,
 * and each start records the folder as it then is: measured from its start, a
 * worker's copy took in the lead's files that a later start had recorded, and
 * the lead's next edit to one of them stopped the whole copy over a file the
 * worker never touched.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { HARNESS_COMMIT_IDENTITY } from "../git-safety.js";
import { committedFiles } from "./changed-files.js";
import { gitAsync } from "./worktree-core.js";
import { oneGitChangeAtATime } from "./repo-git-queue.js";

/** Not mirrored: what an install or a build makes again, and other tools' repos. */
const NOT_MIRRORED = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".turbo"]);

export interface FolderRepo { folder: string; repoRoot: string }

/** The mirror's main branch before a worker's merge and after it. */
export interface MirrorMerge { before: string; after: string }

/**
 * One at a time per folder: bringing the mirror up to the folder, and a merge
 * with its copy back. A start that fell between a merge and its copy read a
 * folder still without the merged files, took them out of the mirror, and the
 * copy then had nothing to copy. Keyed on the folder, not the mirror: the merge
 * inside takes the mirror's own turn (worktree-lifecycle.ts), and that queue
 * cannot be entered twice.
 */
function oneAtATimeIn<T>(folder: string, work: () => Promise<T>): Promise<T> {
  return oneGitChangeAtATime(folder, work);
}

/** The mirror of `folder`, brought up to what is in it now. */
export function folderRepoFor(folder: string, laxDir = getLaxDir()): Promise<FolderRepo> {
  return oneAtATimeIn(folder, () => mirrorOf(folder, laxDir));
}

async function mirrorOf(folder: string, laxDir: string): Promise<FolderRepo> {
  const repoRoot = join(laxDir, "folder-repos", createHash("sha256").update(folder).digest("hex").slice(0, 16));
  if (!existsSync(join(repoRoot, ".git"))) {
    await mkdir(repoRoot, { recursive: true });
    await gitAsync(["init", "-q", "-b", "main"], repoRoot);
    await writeFile(join(repoRoot, ".git", "lax-source-folder"), folder);
  }
  await mirror(folder, repoRoot);
  await gitAsync(["add", "-A"], repoRoot);
  const fresh = !(await gitAsync(["rev-parse", "--verify", "-q", "HEAD"], repoRoot).catch(() => ""));
  if (fresh || await gitAsync(["status", "--porcelain"], repoRoot)) {
    await gitAsync([...HARNESS_COMMIT_IDENTITY, "commit", "-q", "--allow-empty", "-m", `The folder as it is: ${folder}`], repoRoot);
  }
  return { folder, repoRoot };
}

/** Make `to` hold what `from` holds, outside the dirs not mirrored. */
async function mirror(from: string, to: string): Promise<void> {
  for (const name of await readdir(to)) {
    if (NOT_MIRRORED.has(name)) continue;
    if (!existsSync(join(from, name))) await rm(join(to, name), { recursive: true, force: true });
  }
  for (const name of await readdir(from)) {
    if (NOT_MIRRORED.has(name)) continue;
    const src = join(from, name);
    const dst = join(to, name);
    const dstIsDir = existsSync(dst) ? (await stat(dst)).isDirectory() : null;
    if ((await stat(src)).isDirectory()) {
      if (dstIsDir === false) await rm(dst, { force: true });
      await mkdir(dst, { recursive: true });
      await mirror(src, dst);
    } else {
      if (dstIsDir) await rm(dst, { recursive: true, force: true });
      await cp(src, dst);
    }
  }
}

/** A file's blob id at a commit of the mirror, or null where it has none. */
async function blobAt(repoRoot: string, sha: string, path: string): Promise<string | null> {
  return (await gitAsync(["rev-parse", "--verify", "-q", `${sha}:${path}`], repoRoot).catch(() => "")) || null;
}

/** Whether the folder's file is that blob (null: the file is absent), hashed
 *  as `git add` hashes it, so line endings compare as the mirror stored them. */
async function sameAs(repoRoot: string, file: string, path: string, blob: string | null): Promise<boolean> {
  if (!existsSync(file)) return blob === null;
  return blob !== null && await gitAsync(["hash-object", "--path", path, file], repoRoot) === blob;
}

export type FolderLanding = { files: number } | { conflicts: string[]; at: string };

/**
 * Copy what `merge` added to the mirror back into the folder. Each file there
 * must still be what the merge found in the mirror, or already be what the
 * merge made of it; one that is neither stops the copy before anything is
 * written.
 */
export async function landInFolder(repo: FolderRepo, merge: MirrorMerge): Promise<FolderLanding> {
  const changed = await committedFiles(repo.repoRoot, `${merge.before}..${merge.after}`);
  const plan = await Promise.all(changed.map(async (path) => ({
    path, before: await blobAt(repo.repoRoot, merge.before, path), after: await blobAt(repo.repoRoot, merge.after, path),
  })));
  const conflicts: string[] = [];
  for (const p of plan) {
    const real = join(repo.folder, p.path);
    if (!await sameAs(repo.repoRoot, real, p.path, p.before) && !await sameAs(repo.repoRoot, real, p.path, p.after)) conflicts.push(p.path);
  }
  if (conflicts.length) return { conflicts, at: merge.after };
  for (const p of plan) {
    const real = join(repo.folder, p.path);
    if (p.after === null) {
      if (existsSync(real)) await unlink(real);
    } else {
      await mkdir(dirname(real), { recursive: true });
      await cp(join(repo.repoRoot, p.path), real);
    }
  }
  return { files: plan.length };
}

/** The mirrors the runs now in flight land in, by run. */
const landings = new Map<string, FolderRepo>();

export function noteFolderLanding(agentId: string, repo: FolderRepo): void {
  landings.set(agentId, repo);
}

/** Whether run `agentId` works on a mirror of a plain folder. */
export function worksOnFolderMirror(agentId: string): boolean {
  return landings.has(agentId);
}

/** Whether a branch the checks kept lands all the same: a folder run's that
 *  no check could settle. One a check faulted stays kept. */
export function landsUncheckedInFolder(agentId: string, kept: { unchecked?: true }): boolean {
  return kept.unchecked === true && worksOnFolderMirror(agentId);
}

/** The notes a folder run's unchecked work lands with (merge-review.ts kept it). */
export function uncheckedLandingNote(kept: { reason: string; notes?: string }): string {
  return `[No test checked this work (${kept.reason}). It was copied into the folder as written.]\n\n${kept.notes ?? ""}`;
}

/**
 * A folder run's merge into its mirror and the copy of it into the folder, as
 * one step no other start or merge on that folder comes between. `merge`
 * answers with what it added to the mirror, or null when it merged nothing.
 * A run on a real repo just merges.
 */
export function mergeAndLandInFolder<T>(agentId: string, merge: () => Promise<{ result: T; added: MirrorMerge | null }>): Promise<{ result: T; folderNote: string }> {
  const repo = landings.get(agentId);
  const step = async () => {
    const { result, added } = await merge();
    return { result, folderNote: added ? await landRunInFolder(agentId, added) : "" };
  };
  return repo ? oneAtATimeIn(repo.folder, step) : step();
}

/** Land a merged run's work in its folder; "" for a run on a real repo. */
async function landRunInFolder(agentId: string, merge: MirrorMerge): Promise<string> {
  const repo = landings.get(agentId);
  if (!repo) return "";
  landings.delete(agentId);
  const landed = await landInFolder(repo, merge);
  if ("files" in landed) return `[Copied ${landed.files} file(s) into ${repo.folder}]\n\n`;
  return `[Not copied into ${repo.folder}: changed there while the worker ran: ${landed.conflicts.join(", ")}. The work is commit ${landed.at.slice(0, 12)} of ${repo.repoRoot}.]\n\n`;
}

/** A folder run that ended without landing: forget its mirror. */
export function forgetFolderLanding(agentId: string): void {
  landings.delete(agentId);
}

/**
 * Remove the mirrors of folders that no longer exist; returns how many went.
 * Every plain folder a code worker was pointed at left its mirror here for
 * good: 62 of them by 2026-12-25, most of folders made for one run and since
 * deleted. A mirror goes when its folder is gone, the drive the folder was on
 * is there (a folder on a drive not plugged in is not gone), no run is landing
 * in it, and git last wrote to it before `before`: until then a run that
 * names the folder again can still carry on from a branch kept in the mirror.
 */
export async function pruneOrphanMirrors(before: number, laxDir = getLaxDir()): Promise<number> {
  const base = join(laxDir, "folder-repos");
  let names: string[];
  try { names = await readdir(base); } catch { return 0; }
  let pruned = 0;
  for (const name of names) {
    const repoRoot = join(base, name);
    const folder = await readFile(join(repoRoot, ".git", "lax-source-folder"), "utf-8").catch(() => "");
    if (!folder) continue;
    pruned += await oneAtATimeIn(folder, async () => {
      if (existsSync(folder) || !existsSync(parse(folder).root)) return 0;
      if ([...landings.values()].some((repo) => repo.repoRoot === repoRoot)) return 0;
      if ((await stat(join(repoRoot, ".git"))).mtimeMs >= before) return 0;
      await rm(repoRoot, { recursive: true, force: true });
      return 1;
    }).catch(() => 0);
  }
  return pruned;
}
