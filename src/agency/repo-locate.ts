/**
 * Which repo a file belongs to, for coordinating agents that work in parallel
 * (ADR 0007 §1). The coordination space is the repo, not the folder: the main
 * checkout and every worktree of it share one `repoKey` (the git common dir),
 * so an agent in `agent/ab12` and a chat in the main folder see each other.
 *
 * Read from disk, never by running git. A folder with no
 * git above it falls back to `fallbackRoot` (the session's project folder)
 * when the file is inside it; anything else is in no coordination space.
 */
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readCommonGitDir } from "./git-common-dir.js";

export interface RepoPlace {
  /** The repo's identity: its git common dir (or `dir:<folder>`), real-path,
   *  case-folded on Windows. Equal for every worktree of one repo. */
  repoKey: string;
  /** The checkout the file is in: the main working tree or a worktree. */
  checkout: string;
  /** The file's path inside that checkout, `/`-separated. */
  rel: string;
}

function realOrSelf(p: string): string {
  try { return realpathSync.native(p); } catch { return p; }
}

function keyOf(p: string): string {
  const real = realOrSelf(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" || process.platform === "darwin" ? real.toLowerCase() : real;
}

/** Whether two paths name one folder, however each is spelled. */
export function isSameFolder(a: string, b: string): boolean {
  return keyOf(a) === keyOf(b);
}

function checkoutOf(dir: string): { repoKey: string; checkout: string } | null {
  // The build harness reuses worktree paths, even across different repos.
  // A folder path is not a stable cache key for its Git identity.
  for (let cur = dir; ; cur = dirname(cur)) {
    if (existsSync(join(cur, ".git"))) {
      const common = readCommonGitDir(cur);
      return common ? { repoKey: keyOf(common), checkout: realOrSelf(cur) } : null;
    }
    if (dirname(cur) === cur) break;
  }
  return null;
}

function within(root: string, p: string): string | null {
  const rel = relative(root, p);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep).join("/");
}

/** Where `absPath` sits for coordination, or null when it is in no repo and
 *  not under `fallbackRoot`. The file need not exist yet. */
export function locateInRepo(absPath: string, fallbackRoot?: string): RepoPlace | null {
  if (!isAbsolute(absPath)) return null;
  const target = resolve(absPath);
  const repo = checkoutOf(dirname(target));
  if (repo) {
    const rel = within(repo.checkout, realOrSelf(dirname(target))) ?? "";
    const name = target.slice(dirname(target).length + 1);
    return { ...repo, rel: rel ? `${rel}/${name}` : name };
  }
  if (!fallbackRoot) return null;
  const root = realOrSelf(fallbackRoot);
  const rel = within(root, target);
  return rel ? { repoKey: `dir:${keyOf(root)}`, checkout: root, rel } : null;
}
