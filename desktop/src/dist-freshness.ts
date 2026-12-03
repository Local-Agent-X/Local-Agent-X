// Single source of truth for "is a compiled dist/ current for its source
// tree?" — server dist (server-process.ts chooses dist vs tsx at spawn,
// reconcile.ts decides a pre-launch rebuild) and desktop dist (reconcile.ts
// decides a rebuild + relaunch). Keeping the check in one place stops those
// callers from drifting into different answers.
//
// Two independent staleness signals, ANDed — dist is fresh only if BOTH agree:
//
//  1. mtime sweep (distNewerThanSources): `npm run build` runs a full
//     (non-incremental) tsc, so after a build dist/index.js is newer than every
//     source file. Metadata-only stat sweep (no content reads for Defender to
//     scan) that short-circuits on the first stale file. Catches uncommitted
//     dev edits instantly — an edited .ts is newer than dist.
//
//  2. git-HEAD stamp (builtRefFresh): `npm run build` records the checked-out
//     commit in <dist>/.builtref. A `git pull` moves HEAD but leaves dist
//     compiled from the OLD commit; the mtime sweep can miss this when a build
//     (or an OTA copy that stamps dist newer than src) left dist mtime ahead of
//     the pulled source. Comparing the stamped commit to the live HEAD catches
//     it deterministically, with no content reads.
//
// The stamp check is scoped to git checkouts (the only place this happens):
// installed apps ship no .git, so builtRefFresh returns true and the mtime
// sweep alone governs — exactly the pre-existing behavior. It is also
// monotonic: it can only ADD staleness (→ the correct tsx/rebuild fallback),
// never call a stale dist fresh. So the worst case it can introduce is one
// slower boot, never running stale code. The server's version
// (serverStampCoversHead) also accepts a stamp behind HEAD when git shows that
// every change since it is a path the build never reads; when git cannot say,
// it is stale as before.
//
// OTA caveat the mtime sweep still relies on: copying pre-built dist trees over
// an install (copyFile stamps copy-time, and `dist` sorts before `src`) leaves
// source newer than output and fools the mtime check. The updater refreshes
// both dist/index.js and desktop/dist/main.js after the copy so validated,
// freshly-built outputs still read as fresh.

import { execFile } from "child_process";
import { existsSync, readFileSync } from "fs";
import { readdir, stat } from "fs/promises";
import { join } from "path";

// Async on purpose — this sweep stats every .ts under src/ (~1200 files) and
// runs on the Electron MAIN thread at every startServer(), including the
// mid-session restarts an OTA rolling update or crash-recovery triggers. The
// synchronous version froze ALL windows for the whole sweep (Defender
// intercepts each stat; measured in the ~15s class on Windows), which users
// felt as a random whole-app freeze while typing. Awaiting per-directory
// batches keeps the event loop live for the identical result.
async function distNewerThanSources(distFile: string, srcDir: string): Promise<boolean> {
  if (!existsSync(distFile)) return false;
  const distMtime = (await stat(distFile)).mtimeMs;
  const stack = [srcDir];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    const files: string[] = [];
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      // A test never runs in the app, so one checked out after the build
      // (a commit that only touched tests) does not make the build stale.
      if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) files.push(p);
    }
    const stats = await Promise.all(files.map(f => stat(f).catch(() => null)));
    if (stats.some(s => s !== null && s.mtimeMs > distMtime)) return false;
  }
  return true;
}

// Resolve the currently checked-out commit by reading .git directly — no `git`
// subprocess (fast, and works when git isn't on the GUI-launched PATH). Returns
// null when projectRoot is not a git checkout (the installed-app case) or HEAD
// can't be resolved, both of which mean "the stamp check does not apply."
export function currentGitHead(projectRoot: string): string | null {
  const gitDir = join(projectRoot, ".git");
  if (!existsSync(gitDir)) return null;
  try {
    const head = readFileSync(join(gitDir, "HEAD"), "utf-8").trim();
    if (!head.startsWith("ref:")) return head || null; // detached HEAD → raw sha
    const ref = head.slice(4).trim();
    const looseRef = join(gitDir, ref);
    if (existsSync(looseRef)) return readFileSync(looseRef, "utf-8").trim() || null;
    // packed-refs fallback (loose ref file absent after gc/clone)
    const packed = join(gitDir, "packed-refs");
    if (existsSync(packed)) {
      for (const line of readFileSync(packed, "utf-8").split("\n")) {
        if (!line || line.startsWith("#") || line.startsWith("^")) continue;
        const sp = line.indexOf(" ");
        if (sp > 0 && line.slice(sp + 1).trim() === ref) return line.slice(0, sp).trim();
      }
    }
    return null;
  } catch {
    return null;
  }
}

// True unless we can PROVE the dist was built from a different commit than the
// one checked out now. Absent .git or absent stamp → true (defer to mtime), so
// nothing already deployed regresses.
function builtRefFresh(distDir: string, projectRoot: string): boolean {
  const head = currentGitHead(projectRoot);
  if (head === null) return true; // not a git checkout — mtime is authoritative
  const refFile = join(distDir, ".builtref");
  if (!existsSync(refFile)) return true; // unstamped dist — don't regress
  try {
    return readFileSync(refFile, "utf-8").trim() === head;
  } catch {
    return true;
  }
}

// What the server build (`npm run build:runtime`: build:ari, tsc over src/,
// copy-bundled-assets) never reads, so a commit that changes only these leaves
// a dist built before it exactly as current. Tests compile into dist but never
// run in the app; public/ and config/ are read from the checkout at runtime.
// Anything not listed counts as an input: an unknown path keeps the old answer.
const SERVER_BUILD_UNREAD_DIRS = [".github/", "docs/", "test/", "desktop/", "installer/", "public/", "config/"];

export function serverBuildIgnores(path: string): boolean {
  return path.endsWith(".md") || path.endsWith(".test.ts") || SERVER_BUILD_UNREAD_DIRS.some((d) => path.startsWith(d));
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The paths changed between two commits, or null when git cannot say (not on
 *  PATH, a commit it does not have, a stamp that is not a commit). */
function changedBetween(projectRoot: string, from: string, to: string): Promise<string[] | null> {
  if (!FULL_SHA.test(from) || !FULL_SHA.test(to)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      "git", ["-C", projectRoot, "diff", "--name-only", "--no-renames", from, to],
      { timeout: 5_000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => resolve(err ? null : stdout.split("\n").map((l) => l.trim()).filter(Boolean)),
    );
  });
}

// The server's stamp check. A stamp behind HEAD is still current when every
// commit since it changed only what the build never reads: other sessions
// commit docs, CI and tests to a dev checkout all day, and requiring the exact
// commit sent every launch after one of them through tsx, seconds slower, with
// identical code (2026-12-02). git says what changed, off the main thread and
// only when the stamp and HEAD differ; when it cannot, the dist is stale, as
// before.
async function serverStampCoversHead(distDir: string, projectRoot: string): Promise<boolean> {
  const head = currentGitHead(projectRoot);
  if (head === null) return true; // not a git checkout — mtime is authoritative
  const refFile = join(distDir, ".builtref");
  if (!existsSync(refFile)) return true; // unstamped dist — don't regress
  let stamp: string;
  try { stamp = readFileSync(refFile, "utf-8").trim(); } catch { return true; }
  if (stamp === head) return true;
  const changed = await changedBetween(projectRoot, stamp, head);
  return changed !== null && changed.every(serverBuildIgnores);
}

export async function serverDistIsFresh(projectRoot: string): Promise<boolean> {
  const distDir = join(projectRoot, "dist");
  return await distNewerThanSources(join(distDir, "index.js"), join(projectRoot, "src"))
    && await serverStampCoversHead(distDir, projectRoot);
}

// Desktop (Electron main) counterpart. A gated update pre-builds desktop/dist
// before the restart (update-pipeline.ts), so reconcile can skip the rebuild —
// and the relaunch it forces — when the loaded main process is already current.
export async function desktopDistIsFresh(projectRoot: string): Promise<boolean> {
  const distDir = join(projectRoot, "desktop", "dist");
  return await desktopDistMtimeFresh(projectRoot) && builtRefFresh(distDir, projectRoot);
}

// Mtime-only desktop freshness — deliberately WITHOUT the git-stamp component.
// The stamp goes stale on any HEAD move that never touches desktop/src (a
// server-only pull), where no rebuild is scheduled to re-stamp it; a caller
// deciding whether to WARN about a stale dist (reconcile's stale-dist signal,
// not the rebuild decision) must use this or it nags forever over a dist whose
// content is actually current.
export async function desktopDistMtimeFresh(projectRoot: string): Promise<boolean> {
  return distNewerThanSources(join(projectRoot, "desktop", "dist", "main.js"), join(projectRoot, "desktop", "src"));
}
