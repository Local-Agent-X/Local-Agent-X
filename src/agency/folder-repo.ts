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
 * Copying back never overwrites the owner's own edits. A file that differs
 * from what the worker started from, and from what it wrote, means the owner
 * changed it meanwhile: nothing is copied, and the work stays in the mirror.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { HARNESS_COMMIT_IDENTITY } from "../git-safety.js";
import { gitAsync } from "./worktree-core.js";

/** Not mirrored: what an install or a build makes again, and other tools' repos. */
const NOT_MIRRORED = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "target", ".next", ".turbo"]);

export interface FolderRepo { folder: string; repoRoot: string; baseSha: string }

/** The mirror of `folder`, brought up to what is in it now. */
export async function folderRepoFor(folder: string, laxDir = getLaxDir()): Promise<FolderRepo> {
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
  return { folder, repoRoot, baseSha: await gitAsync(["rev-parse", "HEAD"], repoRoot) };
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
 * Copy what merged into the mirror since `repo.baseSha` back into the folder.
 * Each file there must still be what the worker started from, or already be
 * what it wrote; one that is neither stops the copy before anything is written.
 */
export async function landInFolder(repo: FolderRepo): Promise<FolderLanding> {
  const head = await gitAsync(["rev-parse", "HEAD"], repo.repoRoot);
  const changed = (await gitAsync(["diff", "--name-only", "--no-renames", repo.baseSha, head], repo.repoRoot)).split("\n").filter(Boolean);
  const plan = await Promise.all(changed.map(async (path) => ({
    path, before: await blobAt(repo.repoRoot, repo.baseSha, path), after: await blobAt(repo.repoRoot, head, path),
  })));
  const conflicts: string[] = [];
  for (const p of plan) {
    const real = join(repo.folder, p.path);
    if (!await sameAs(repo.repoRoot, real, p.path, p.before) && !await sameAs(repo.repoRoot, real, p.path, p.after)) conflicts.push(p.path);
  }
  if (conflicts.length) return { conflicts, at: head };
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

/** The note a folder run's unchecked work lands with (merge-review.ts kept it). */
export function uncheckedLandingNote(reason: string): string {
  return `[No test checked this work (${reason}). It was copied into the folder as written.]\n\n`;
}

/** Land a merged run's work in its folder; "" for a run on a real repo. */
export async function landRunInFolder(agentId: string): Promise<string> {
  const repo = landings.get(agentId);
  if (!repo) return "";
  landings.delete(agentId);
  const landed = await landInFolder(repo);
  if ("files" in landed) return `[Copied ${landed.files} file(s) into ${repo.folder}]\n\n`;
  return `[Not copied into ${repo.folder}: changed there while the worker ran: ${landed.conflicts.join(", ")}. The work is commit ${landed.at.slice(0, 12)} of ${repo.repoRoot}.]\n\n`;
}

/** A folder run that ended without landing: forget its mirror. */
export function forgetFolderLanding(agentId: string): void {
  landings.delete(agentId);
}
