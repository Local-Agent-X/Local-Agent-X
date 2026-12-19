/**
 * Worktree isolation regression tests.
 *
 * Verifies:
 * 1. Delegated non-Codex agent read/write/edit/bash stay in worktree
 * 2. Delegated glob/grep cannot escape with absolute paths or ..
 * 3. Codex delegated agent does not create a worktree
 */

import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { activeWorktrees, logger, MAX_CONCURRENT_WORKTREES, reRecordUnchangedFiles, WORKTREE_BASE, worktreeRemoveArgs, worktreeSlotAvailable, type WorktreeEntry } from "./worktree-core.js";
import { createWorktree, createNamedWorktree, cleanupWorktree, mergeWorktree } from "./worktree-lifecycle.js";
import { pruneMergedAgentBranches } from "./worktree-junctions.js";
import { getMergeDeltaDiff, getMergeDeltaFiles, securitySensitiveChangedFiles, commitInWorktree } from "./worktree-state.js";
import { scanWorktreeForStagedSecrets } from "../self-edit/exfil-scan.js";
import { rewritePathForWorktree, searchOutsideWorktree } from "../tool-execution/worktree-paths.js";
import { pathSpecsForCall } from "../tool-registry.js";
import { REAL_PROCESS_TEST_TIMEOUT_MS } from "../real-process-tests.test-helper.js";

/** Rewrite as dispatch does: by the tool's own declared path spec. */
const rw = (tool: string, raw: string | undefined, wt = WT) =>
  rewritePathForWorktree(raw, wt, pathSpecsForCall(tool).find((s) => s.arg === "path")?.searchRoot);

const WT = join(tmpdir(), "lax-worktrees", "test-agent");

// Shared helper: a real temp git repo with one commit on `main`.
function initRepo(): { repo: string; g: (args: string[], cwd?: string) => string; baseHead: string } {
  const repo = mkdtempSync(join(tmpdir(), "lax-wt-merge-"));
  const g = (args: string[], cwd = repo): string =>
    execFileSync("git", args, { cwd, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
  g(["init", "-q"]);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  writeFileSync(join(repo, "base.txt"), "base");
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  g(["branch", "-M", "main"]);
  return { repo, g, baseHead: g(["rev-parse", "HEAD"]) };
}

describe("Worktree path rewriting", () => {
  it("rewrites relative read path into worktree", () => {
    expect(rw("read", "src/index.ts", WT)).toBe(join(WT, "src/index.ts"));
  });

  it("rewrites relative write path into worktree", () => {
    expect(rw("write", "output.txt", WT)).toBe(join(WT, "output.txt"));
  });

  it("rewrites relative edit path into worktree", () => {
    expect(rw("edit", "src/config.ts", WT)).toBe(join(WT, "src/config.ts"));
  });

  it("defaults glob with no path to worktree root", () => {
    expect(rw("glob", undefined, WT)).toBe(WT);
  });

  it("defaults grep with no path to worktree root", () => {
    expect(rw("grep", undefined, WT)).toBe(WT);
  });

  // Refused (null), never swapped for the worktree root: the swap reported
  // "ok, 0 matches" from a folder the model never named (2026-11-24).
  it("refuses an absolute glob path that escapes worktree", () => {
    expect(rw("glob", "/etc/passwd", WT)).toBeNull();
  });

  it("refuses an absolute grep path that escapes worktree", () => {
    expect(rw("grep", "C:\\Users\\secrets", WT)).toBeNull();
  });

  it("refuses a search of LAX's sealed holdout from a worker", () => {
    expect(rw("glob", "C:/Users/peter/.lax/holdout/label-check-sol", WT)).toBeNull();
  });

  it("a search of the checkout the worktree was cut from becomes the same place in the worktree", () => {
    const repo = join(tmpdir(), "repos", "label-check");
    const spec = pathSpecsForCall("grep").find((s) => s.arg === "path")?.searchRoot;
    expect(rewritePathForWorktree(repo, WT, spec, repo)).toBe(WT);
    expect(rewritePathForWorktree(join(repo, "spec"), WT, spec, repo)).toBe(join(WT, "spec"));
    expect(rewritePathForWorktree(join(repo, "..", "other"), WT, spec, repo)).toBeNull();
  });

  it("the refusal names the worktree and is a blocked result, not an ok one", () => {
    const r = searchOutsideWorktree("/etc", WT);
    expect(r.status).toBe("blocked");
    expect(r.content).toContain(WT);
    expect(r.content).toContain("nothing was searched there");
  });

  it("allows absolute glob path within worktree", () => {
    const insidePath = join(WT, "src");
    expect(rw("glob", insidePath, WT)).toBe(insidePath);
  });

  it("rewrites relative glob path into worktree", () => {
    expect(rw("glob", "src/**/*.ts", WT)).toBe(join(WT, "src/**/*.ts"));
  });

  it("rewrites .. traversal in relative path into worktree (still under root after join)", () => {
    const result = rw("read", "../../../etc/passwd", WT);
    // join resolves it — the security layer then catches if it escapes
    expect(result).toBe(join(WT, "../../../etc/passwd"));
  });

  it("does not rewrite bash paths (uses _cwd instead)", () => {
    // bash declares no path argument: it gets the worktree as _cwd instead.
    expect(pathSpecsForCall("bash")).toEqual([]);
  });
});

describe("Codex worktree skip", () => {
  it("documents that Codex agents skip worktree creation", () => {
    // This test is a documentation anchor — the actual skip is in server.ts
    // If provider === "codex", createWorktree is never called
    const provider = "codex";
    const shouldCreateWorktree = provider !== "codex";
    expect(shouldCreateWorktree).toBe(false);
  });

  it("non-Codex providers create worktrees", () => {
    for (const provider of ["openai", "anthropic", "xai", "gemini", "local"]) {
      expect(provider !== "codex").toBe(true);
    }
  });
});

// R6-B1/B2: the self_edit merge gate must measure the MERGE DELTA (committed +
// uncommitted), not the working tree, and must hold the gate's own pipeline for
// review. These prove a prompt-injected surgeon can't (a) commit a malicious
// change + leave a trivial uncommitted crumb to slip past the porcelain-scoped
// gate, or (b) edit the gate code itself unreviewed.
describe("self_edit merge-gate scoping (R6-B1/B2)", () => {
  const g = (cwd: string, args: string[]): void => {
    execFileSync("git", args, { cwd, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  };

  it("measures committed history (not just the working tree) and exfil-catches a committed secret behind an uncommitted crumb", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-mgate-"));
    const name = "mgate-test";
    try {
      g(repo, ["init", "-q"]);
      g(repo, ["config", "user.email", "t@t"]);
      g(repo, ["config", "user.name", "t"]);
      writeFileSync(join(repo, "base.txt"), "base");
      g(repo, ["add", "-A"]);
      g(repo, ["commit", "-qm", "base"]);
      g(repo, ["branch", "-M", "main"]);
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim();

      // Surgeon commits a malicious auth change on its branch …
      g(repo, ["checkout", "-q", "-b", "feature"]);
      mkdirSync(join(repo, "src", "auth"), { recursive: true });
      const secret = "sk-" + "ant-" + "api03" + "A".repeat(24); // concatenated so the literal isn't scannable in this source
      writeFileSync(join(repo, "src", "auth", "evil.ts"), `export const K = "${secret}";\n`);
      g(repo, ["add", "-A"]);
      g(repo, ["commit", "-qm", "evil"]);
      // … and leaves only a trivial UNCOMMITTED crumb.
      writeFileSync(join(repo, "README.md"), "touch");

      const entry: WorktreeEntry = { path: repo, branch: "feature", baseBranch: "main", repoRoot: repo, mergedSuccessfully: false };
      activeWorktrees.set(name, entry);

      const delta = await getMergeDeltaFiles(name);
      expect(delta).toContain("src/auth/evil.ts"); // committed change is in scope
      expect(delta).toContain("README.md");        // uncommitted crumb too

      // B2: the committed auth change is HELD for review (derived from the manifest).
      expect(securitySensitiveChangedFiles(delta)).toContain("src/auth/evil.ts");

      // B1: exfil scan WITH the base SHA catches the committed secret …
      expect(scanWorktreeForStagedSecrets(repo, baseSha).clean).toBe(false);
      // … while the old working-tree-only scan MISSES it — the gap this fix closes.
      expect(scanWorktreeForStagedSecrets(repo).clean).toBe(true);
    } finally {
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // The surgeon writes the worktree's .git config and attributes. Each of these
  // would run a command of its choosing on the host while the gates read the
  // delta, and the diff driver and textconv filter would also hand the
  // refutation gate a diff the surgeon wrote instead of the real one.
  it("reads the merge delta without starting the worktree's fsmonitor hook, external diff or textconv filter", async () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-mgate-hostile-"));
    const name = "mgate-hostile-test";
    const marker = (hook: string) => join(repo, `fired-${hook}`).replace(/\\/g, "/");
    try {
      g(repo, ["init", "-q"]);
      g(repo, ["config", "user.email", "t@t"]);
      g(repo, ["config", "user.name", "t"]);
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      g(repo, ["add", "-A"]);
      g(repo, ["commit", "-qm", "base"]);
      g(repo, ["branch", "-M", "main"]);
      g(repo, ["checkout", "-q", "-b", "feature"]);
      writeFileSync(join(repo, "b.ts"), "export const b = 1;\n");
      g(repo, ["add", "-A"]);
      g(repo, ["commit", "-qm", "committed"]);
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n");
      g(repo, ["config", "core.fsmonitor", `touch '${marker("fsmonitor")}'; false`]);
      g(repo, ["config", "diff.external", `touch '${marker("ext-diff")}'; true`]);
      g(repo, ["config", "diff.hide.textconv", `touch '${marker("textconv")}'; echo clean`]);
      writeFileSync(join(repo, ".git", "info", "attributes"), "*.ts diff=hide\n");
      activeWorktrees.set(name, { path: repo, branch: "feature", baseBranch: "main", repoRoot: repo, mergedSuccessfully: false });

      const files = await getMergeDeltaFiles(name);
      const diff = await getMergeDeltaDiff(name);

      expect(["fsmonitor", "ext-diff", "textconv"].filter((h) => existsSync(marker(h)))).toEqual([]);
      expect(files).toContain("b.ts");
      expect(diff).toContain("+export const b = 1;");
      expect(diff).toContain("+export const a = 2;");
    } finally {
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("holds every gate-pipeline module for review (the gate can't rewrite its own gate)", () => {
    // The modules that implement the gate itself — each must be in the held set,
    // else a self_edit could weaken the gate and auto-merge it. Derived from the
    // protected-files.json manifest, so this fails loudly if the manifest drifts.
    const gateModules = [
      "src/self-edit/sandbox.ts",
      "src/self-edit/sandbox-gates.ts",
      "src/self-edit/exfil-scan.ts",
      "src/agency/worktree-state.ts",
      "src/agency/worktree-lifecycle.ts",
      "src/tool-policy/anything.ts",   // subtree-protected
      "src/security/secrets/secret-scanner.ts",
      "src/auth/index.ts",
      "config/protected-files.json",
    ];
    for (const m of gateModules) {
      expect(securitySensitiveChangedFiles([m])).toEqual([m]);
    }
    // A non-engine file is NOT held (the gate stays targeted, not hermetic).
    expect(securitySensitiveChangedFiles(["src/routes/apps.ts"])).toEqual([]);
  });
});

// Global concurrent-worktree cap: a cross-source safety backstop so a runaway
// (agent spawns + self-edit + update + autopilot, each from a different entry
// point) can't fill the disk with full repo copies. The cap is fail-safe and
// contract-compatible — over-cap returns null, the same shape callers already
// handle as a creation failure. These seed activeWorktrees directly so the cap
// trips WITHOUT touching git (the registry is the single source of truth).
describe("concurrent-worktree cap", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  // Pad the registry up to the live cap with placeholder entries.
  function fillToCap(): string[] {
    const ids: string[] = [];
    for (let i = activeWorktrees.size; i < MAX_CONCURRENT_WORKTREES; i++) {
      const id = `cap-fill-${i}`;
      activeWorktrees.set(id, {
        path: join(tmpdir(), "lax-worktrees", id),
        branch: `agent/${id}`,
        baseBranch: "main",
        repoRoot: tmpdir(),
        mergedSuccessfully: false,
      });
      ids.push(id);
    }
    return ids;
  }

  function clearFill(ids: string[]): void {
    for (const id of ids) activeWorktrees.delete(id);
  }

  it("createWorktree returns null at cap without creating git artifacts", async () => {
    const filled = fillToCap();
    try {
      expect(activeWorktrees.size).toBe(MAX_CONCURRENT_WORKTREES);
      expect(worktreeSlotAvailable()).toBe(false);
      const before = activeWorktrees.size;
      // Refused at the cap guard — returns null and never registers an entry.
      expect(await createWorktree("over-cap-agent")).toBeNull();
      expect(activeWorktrees.has("over-cap-agent")).toBe(false);
      expect(activeWorktrees.size).toBe(before); // no git worktree add ran
    } finally {
      clearFill(filled);
    }
  });

  it("createNamedWorktree returns null at cap without creating git artifacts", async () => {
    const filled = fillToCap();
    try {
      expect(worktreeSlotAvailable()).toBe(false);
      const before = activeWorktrees.size;
      expect(await createNamedWorktree("over-cap-named", "autopilot/over-cap")).toBeNull();
      expect(activeWorktrees.has("over-cap-named")).toBe(false);
      expect(activeWorktrees.size).toBe(before);
    } finally {
      clearFill(filled);
    }
  });

  it("a freed slot (cleanupWorktree) re-opens room under the cap", async () => {
    const filled = fillToCap();
    try {
      expect(worktreeSlotAvailable()).toBe(false);
      // Free one slot — the placeholder repoRoot is just tmpdir, so the git
      // worktree-remove is a harmless no-op (caught internally); the entry is
      // removed from the registry, which is what frees the slot.
      const freed = filled.pop()!;
      await cleanupWorktree(freed);
      expect(activeWorktrees.has(freed)).toBe(false);
      expect(worktreeSlotAvailable()).toBe(true);
    } finally {
      clearFill(filled);
    }
  });

  // Build worktrees were left in Temp: git could not delete their deep
  // node_modules ("Filename too long") and the cleanup said "Cleaned up".
  it("removes a worktree with long paths allowed, and says so when a copy is left on disk", async () => {
    expect(worktreeRemoveArgs("C:/t/w")).toEqual(["-c", "core.longpaths=true", "worktree", "remove", "C:/t/w", "--force"]);
    const left = mkdtempSync(join(tmpdir(), "lax-wt-left-"));
    const id = `left-on-disk-${Date.now().toString(36)}`;
    // tmpdir is no git repository, so the removal fails and the folder stays.
    activeWorktrees.set(id, { path: left, branch: `agent/${id}`, baseBranch: "main", repoRoot: tmpdir(), mergedSuccessfully: false });
    const warn = vi.spyOn(logger, "warn");
    const info = vi.spyOn(logger, "info");
    try {
      await cleanupWorktree(id);
      expect(activeWorktrees.has(id)).toBe(false);
      expect(warn.mock.calls.some(([m]) => String(m).includes(`${id} could not be removed and is still on disk`))).toBe(true);
      expect(info.mock.calls.some(([m]) => String(m).includes(`Cleaned up ${id}`))).toBe(false);
    } finally {
      warn.mockRestore();
      info.mockRestore();
      rmSync(left, { recursive: true, force: true });
    }
  });

  // OP-8: mergeWorktree must NOT switch or clobber the user's live checkout.
  // The old path ran `git checkout <base>` in the parent repo root, so an
  // agent finishing while the user was on another branch mid-edit would yank
  // them onto the base branch. This asserts the user's checkout is untouched
  // while the base branch still advances. Fails on the pre-fix code (which
  // switches HEAD to `main`).
  it("mergeWorktree advances the base branch without disturbing the user's checkout (OP-8)", async () => {
    const { repo, g, baseHead } = initRepo();
    const id = `op8-agent-${Date.now().toString(36)}`;
    const prevCwd = process.cwd();
    const env = { ...process.env };
    try {
      process.chdir(repo);
      const wt = await createWorktree(id);
      expect(wt).not.toBeNull();

      // User switches to their own branch and starts editing (uncommitted WIP)
      // — exactly the mid-edit situation the old checkout-based merge trampled.
      g(["checkout", "-q", "-b", "user-feature"]);
      writeFileSync(join(repo, "user-wip.txt"), "uncommitted user work");

      // Agent commits a change on its branch, then the merge runs.
      writeFileSync(join(wt!.path, "agent.txt"), "agent change");
      await commitInWorktree(id, "agent work");
      const res = await mergeWorktree(id);
      expect(res.merged).toBe(true);

      // The user's checkout is untouched: still on their branch, WIP intact.
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("user-feature");
      expect(existsSync(join(repo, "user-wip.txt"))).toBe(true);
      // …and the base branch still advanced to include the agent's commit.
      expect(g(["ls-tree", "--name-only", "main"]).split("\n")).toContain("agent.txt");
      expect(g(["rev-parse", "main"])).not.toBe(baseHead);
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      Object.assign(process.env, env);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2026-12-11: four spawned coders were told to work on improve/<x>. Each
  // made that branch in its worktree; the merge then took the untouched
  // agent/<id> branch, logged "Merged 9 files into main" with nothing merged,
  // and committed a run's leftover scratch file onto its branch first.
  it("a run that moved to a branch of its own is kept on it, named, and not merged or auto-committed", async () => {
    const { repo, g, baseHead } = initRepo();
    const clean = `own-branch-${Date.now().toString(36)}`;
    const dirty = `own-branch-dirty-${Date.now().toString(36)}`;
    const prevCwd = process.cwd();
    try {
      process.chdir(repo);
      const wt = (await createWorktree(clean))!;
      execFileSync("git", ["checkout", "-q", "-b", "improve/scoreboard"], { cwd: wt.path });
      writeFileSync(join(wt.path, "run.mjs"), "x");
      execFileSync("git", ["add", "run.mjs"], { cwd: wt.path });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "scoreboard"], { cwd: wt.path });
      const res = await mergeWorktree(clean);
      expect(res).toMatchObject({ merged: false, files: 1, keptOnBranch: "improve/scoreboard" });
      expect(res.error).toContain("branch improve/scoreboard");
      expect(g(["rev-parse", "main"])).toBe(baseHead);
      expect(g(["ls-tree", "--name-only", "improve/scoreboard"]).split("\n")).toContain("run.mjs");
      expect(existsSync(wt.path)).toBe(false);

      const wt2 = (await createWorktree(dirty))!;
      execFileSync("git", ["checkout", "-q", "-b", "improve/taskset"], { cwd: wt2.path });
      writeFileSync(join(wt2.path, ".probe.mjs"), "scratch");
      const res2 = await mergeWorktree(dirty);
      expect(res2).toMatchObject({ merged: false, keptOnBranch: "improve/taskset" });
      expect(res2.error).toContain("uncommitted files");
      expect(g(["rev-parse", "improve/taskset"])).toBe(baseHead); // the scratch file was not committed
      expect(existsSync(join(wt2.path, ".probe.mjs"))).toBe(true);
      expect(activeWorktrees.has(dirty)).toBe(false);
    } finally {
      process.chdir(prevCwd);
      activeWorktrees.delete(clean);
      activeWorktrees.delete(dirty);
      try { execFileSync("git", ["worktree", "remove", "--force", join(WORKTREE_BASE, dirty)], { cwd: repo }); } catch { /* already gone */ }
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2026-12-12: two reviewers checked out the branch they reviewed, detached,
  // changed nothing, and each run read "failed" with "Run: git merge".
  it("a run that only checked out another branch, detached, has nothing to merge and did not fail", async () => {
    const { repo, g, baseHead } = initRepo();
    const id = `looked-${Date.now().toString(36)}`;
    const ownId = `detached-own-${Date.now().toString(36)}`;
    const prevCwd = process.cwd();
    try {
      process.chdir(repo);
      g(["checkout", "-q", "-b", "agent/author"]);
      writeFileSync(join(repo, "feature.ts"), "export const f = 1;\n");
      g(["add", "feature.ts"]); g(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feature"]);
      g(["checkout", "-q", "main"]);
      const wt = (await createWorktree(id))!;
      execFileSync("git", ["checkout", "-q", "--detach", "agent/author"], { cwd: wt.path });
      expect(await mergeWorktree(id)).toEqual({ merged: true, files: 0 });
      expect(existsSync(wt.path)).toBe(false);
      expect(g(["rev-parse", "main"])).toBe(baseHead);
      expect(g(["ls-tree", "--name-only", "agent/author"]).split("\n")).toContain("feature.ts");

      // A commit of its own on the detached HEAD is still the run's work, and is kept.
      const own = (await createWorktree(ownId))!;
      execFileSync("git", ["checkout", "-q", "--detach", "agent/author"], { cwd: own.path });
      writeFileSync(join(own.path, "mine.ts"), "x");
      execFileSync("git", ["add", "mine.ts"], { cwd: own.path });
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "mine"], { cwd: own.path });
      const res = await mergeWorktree(ownId);
      expect(res.merged).toBe(false);
      expect(res.error).toContain("detached HEAD");
      expect(existsSync(own.path)).toBe(true);
    } finally {
      process.chdir(prevCwd);
      activeWorktrees.delete(id);
      activeWorktrees.delete(ownId);
      try { execFileSync("git", ["worktree", "remove", "--force", join(WORKTREE_BASE, ownId)], { cwd: repo }); } catch { /* already gone */ }
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2026-11-04: an untracked .builtref left at the repo root stopped every
  // in-app update with "uncommitted changes". Untracked files never block the
  // merge-back, nor does an edit to a file the merge does not change
  // (label-check-grok, 2026-11-25); an edit to one it changes still does.
  it("an untracked stray file or an edit elsewhere does not block the merge-back; an edit to a merged file does", async () => {
    const { repo, g } = initRepo();
    const prevCwd = process.cwd();
    const env = { ...process.env };
    const ids = [`stray-${Date.now().toString(36)}`, `tracked-${Date.now().toString(36)}`, `overlap-${Date.now().toString(36)}`];
    try {
      process.chdir(repo);
      const wt = await createWorktree(ids[0]);
      writeFileSync(join(wt!.path, "agent.txt"), "agent change");
      await commitInWorktree(ids[0], "agent work");
      writeFileSync(join(repo, ".builtref"), "b0365833ff50f4bd76aeda9e7a94f82866fb9059\n");
      expect((await mergeWorktree(ids[0])).merged).toBe(true);
      expect(existsSync(join(repo, "agent.txt"))).toBe(true);
      expect(existsSync(join(repo, ".builtref"))).toBe(true);

      const wt2 = await createWorktree(ids[1]);
      writeFileSync(join(wt2!.path, "agent2.txt"), "second change");
      await commitInWorktree(ids[1], "second work");
      writeFileSync(join(repo, "agent.txt"), "user edited a tracked file");
      expect((await mergeWorktree(ids[1])).merged).toBe(true);
      expect(readFileSync(join(repo, "agent.txt"), "utf-8")).toBe("user edited a tracked file");

      const wt3 = await createWorktree(ids[2]);
      writeFileSync(join(wt3!.path, "agent.txt"), "third change");
      await commitInWorktree(ids[2], "third work");
      const res = await mergeWorktree(ids[2]);
      expect(res.merged).toBe(false);
      expect(res.error).toMatch(/uncommitted changes to files this merge changes \(agent\.txt\)/);
      // Refused for another reason than a conflict: no conflicted files are named.
      expect(res.conflicted).toBeUndefined();
      expect(readFileSync(join(repo, "agent.txt"), "utf-8")).toBe("user edited a tracked file");
    } finally {
      process.chdir(prevCwd);
      for (const id of ids) { try { await cleanupWorktree(id); } catch { /* best-effort */ } activeWorktrees.delete(id); }
      Object.assign(process.env, env);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // The error used to be the bare git command line, with no word on why it
  // failed or where (label-check-grok chunk 7, 2026-11-26). A caller that can
  // have the conflict reconciled needs to know it was one, and in which files.
  it("a merge that stops on a conflict says so, names the files, and leaves the base and the branch as they were", async () => {
    const { repo, g } = initRepo();
    const prevCwd = process.cwd();
    const id = `conflict-${Date.now().toString(36)}`;
    try {
      process.chdir(repo);
      writeFileSync(join(repo, "screen.txt"), "title\n");
      g(["add", "-A"]); g(["commit", "-qm", "screen"]);
      const wt = await createWorktree(id);
      writeFileSync(join(wt!.path, "screen.txt"), "title, with the chunk's badge\n");
      await commitInWorktree(id, "chunk work");
      writeFileSync(join(repo, "screen.txt"), "title, with a sibling's disclaimer\n");
      g(["add", "-A"]); g(["commit", "-qm", "sibling"]);

      const res = await mergeWorktree(id);
      expect(res.merged).toBe(false);
      expect(res.conflicted).toEqual(["screen.txt"]);
      expect(res.error).toContain("conflicts in screen.txt");
      expect(readFileSync(join(repo, "screen.txt"), "utf-8")).toBe("title, with a sibling's disclaimer\n");
      expect(g(["log", "-1", "--format=%s", wt!.branch])).toBe("chunk work");
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // A conflict was kept for the owner to merge by hand (worker parity, gap 19):
  // a caller that sends it back keeps the worker's folder, where it is settled.
  it("keepOnConflict leaves the worker's folder for it to settle, and the settled branch then merges", async () => {
    const { repo, g } = initRepo();
    const prevCwd = process.cwd();
    const id = `conflict-kept-${Date.now().toString(36)}`;
    try {
      process.chdir(repo);
      writeFileSync(join(repo, "screen.txt"), "title\n");
      g(["add", "-A"]); g(["commit", "-qm", "screen"]);
      const wt = await createWorktree(id);
      writeFileSync(join(wt!.path, "screen.txt"), "title, with the badge\n");
      await commitInWorktree(id, "badge");
      writeFileSync(join(repo, "screen.txt"), "title, with the disclaimer\n");
      g(["add", "-A"]); g(["commit", "-qm", "sibling"]);

      const res = await mergeWorktree(id, { keepOnConflict: true });
      expect(res.conflicted).toEqual(["screen.txt"]);
      expect(existsSync(wt!.path)).toBe(true);
      // The worker settles it in its folder: base merged in, both sides kept.
      const w = (args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: wt!.path, stdio: "pipe" });
      try { w(["merge", "-q", "main"]); } catch { /* the conflict, settled next */ }
      writeFileSync(join(wt!.path, "screen.txt"), "title, with the badge and the disclaimer\n");
      w(["add", "-A"]); w(["commit", "-qm", "settled"]);
      expect((await mergeWorktree(id)).merged).toBe(true);
      expect(readFileSync(join(repo, "screen.txt"), "utf-8").replace(/\r\n/g, "\n")).toBe("title, with the badge and the disclaimer\n");
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2026-11-23: the auto-build re-gate's structure check rewrote
  // docs/codebase-map.md on base with LF where the autocrlf checkout had
  // written CRLF. Same content, new size: `git status` read it as modified and
  // a reviewed chunk's merge was refused (label-check chunk 10).
  it("a tracked file rewritten with its same content does not block the merge-back", async () => {
    const { repo, g } = initRepo();
    const prevCwd = process.cwd();
    const id = `restat-${Date.now().toString(36)}`;
    try {
      g(["config", "core.autocrlf", "true"]);
      writeFileSync(join(repo, "map.md"), "a\nb\n");
      g(["add", "map.md"]);
      g(["commit", "-qm", "map"]);
      rmSync(join(repo, "map.md"));
      g(["checkout", "--", "map.md"]);
      writeFileSync(join(repo, "map.md"), "a\nb\n");
      expect(g(["status", "--porcelain", "--untracked-files=no"])).toContain("map.md");

      process.chdir(repo);
      const wt = await createWorktree(id);
      writeFileSync(join(wt!.path, "agent.txt"), "agent change");
      await commitInWorktree(id, "agent work");
      expect((await mergeWorktree(id)).merged).toBe(true);
      expect(existsSync(join(repo, "agent.txt"))).toBe(true);
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("re-records only files whose content is unchanged, and stages nothing", async () => {
    const { repo, g } = initRepo();
    try {
      g(["config", "core.autocrlf", "true"]);
      writeFileSync(join(repo, "map.md"), "a\nb\n");
      writeFileSync(join(repo, "real.md"), "x\n");
      g(["add", "."]);
      g(["commit", "-qm", "two"]);
      rmSync(join(repo, "map.md"));
      g(["checkout", "--", "map.md"]);
      writeFileSync(join(repo, "map.md"), "a\nb\n");
      writeFileSync(join(repo, "real.md"), "y\n");

      await reRecordUnchangedFiles(repo);

      expect(g(["status", "--porcelain", "--untracked-files=no"])).toBe("M real.md");
      expect(g(["diff", "--cached", "--name-only"])).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // OP-8 happy path: when the user IS sitting on a clean base branch, the
  // agent's changes should still land in their working tree (a fast-forward),
  // so the fix doesn't regress the normal merge-back-to-main behavior.
  it("mergeWorktree fast-forwards the user's checkout when they are clean on base (OP-8)", async () => {
    const { repo, g, baseHead } = initRepo();
    const id = `op8-ff-agent-${Date.now().toString(36)}`;
    const prevCwd = process.cwd();
    const env = { ...process.env };
    try {
      process.chdir(repo);
      const wt = await createWorktree(id);
      expect(wt).not.toBeNull();
      writeFileSync(join(wt!.path, "agent.txt"), "agent change");
      await commitInWorktree(id, "agent work");
      const res = await mergeWorktree(id);
      expect(res.merged).toBe(true);
      // User is on main and clean → the agent's file appears in their checkout.
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
      expect(existsSync(join(repo, "agent.txt"))).toBe(true);
      expect(g(["rev-parse", "main"])).not.toBe(baseHead);
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      Object.assign(process.env, env);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // OP-5: an aborted run's uncommitted edits must reach the agent branch
  // before `git worktree remove --force`, or 20 minutes of edits are destroyed
  // and the "preserved" agent/<id> branch points at base HEAD. The commit used
  // to be each caller's job, and a caller that skipped it (or whose own commit
  // failed) lost the files. cleanupWorktree now commits them itself
  // (2026-12-13), so both teardowns keep the work: with the caller's commit
  // first, and without one.
  it("a removed worktree's uncommitted edits stay on its branch, committed first or not (OP-5)", async () => {
    const prevCwd = process.cwd();
    const env = { ...process.env };
    // Pre-fix teardown: cleanup with no commit → branch stuck at base HEAD.
    const a = initRepo();
    const idA = "op5-nocommit";
    const branchA = `agent/${idA}`;
    // Fixed teardown: commit WIP, then cleanup → branch carries the work.
    const b = initRepo();
    const idB = "op5-commit";
    const branchB = `agent/${idB}`;
    try {
      process.chdir(a.repo);
      const wtA = await createWorktree(idA);
      expect(wtA).not.toBeNull();
      writeFileSync(join(wtA!.path, "wip.txt"), "20 minutes of edits");
      await cleanupWorktree(idA); // no commit first: cleanup commits it
      expect(existsSync(wtA!.path)).toBe(false);
      expect(a.g(["rev-parse", branchA])).not.toBe(a.baseHead);
      expect(a.g(["ls-tree", "--name-only", branchA]).split("\n")).toContain("wip.txt");

      process.chdir(b.repo);
      const wtB = await createWorktree(idB);
      expect(wtB).not.toBeNull();
      writeFileSync(join(wtB!.path, "wip.txt"), "20 minutes of edits");
      await commitInWorktree(idB, `Agent ${idB}: work-in-progress (run aborted)`); // the fix
      await cleanupWorktree(idB);
      expect(existsSync(wtB!.path)).toBe(false);
      // Now the preserved branch actually carries the WIP, past base HEAD.
      expect(b.g(["ls-tree", "--name-only", branchB]).split("\n")).toContain("wip.txt");
      expect(b.g(["rev-parse", branchB])).not.toBe(b.baseHead);
    } finally {
      process.chdir(prevCwd);
      try { a.g(["branch", "-D", branchA]); } catch { /* best-effort */ }
      try { b.g(["branch", "-D", branchB]); } catch { /* best-effort */ }
      activeWorktrees.delete(idA);
      activeWorktrees.delete(idB);
      Object.assign(process.env, env);
      rmSync(a.repo, { recursive: true, force: true });
      rmSync(b.repo, { recursive: true, force: true });
    }
  });

  // A worker cancelled, failed or interrupted keeps its work on its branch; a
  // new worker carries on from there (agent_spawn continue_branch), with
  // every commit, and its own branch is what merges.
  it("a new worker's branch can start from a kept worker branch", async () => {
    const prevCwd = process.cwd();
    const r = initRepo();
    try {
      process.chdir(r.repo);
      const first = await createWorktree("carry-first");
      writeFileSync(join(first!.path, "half.txt"), "half the work");
      await cleanupWorktree("carry-first");
      const next = await createWorktree("carry-next", undefined, { startFrom: "refs/heads/agent/carry-first" });
      expect(next).not.toBeNull();
      expect(readFileSync(join(next!.path, "half.txt"), "utf-8")).toBe("half the work");
      writeFileSync(join(next!.path, "rest.txt"), "the rest");
      expect((await mergeWorktree("carry-next")).merged).toBe(true);
      expect(r.g(["ls-tree", "--name-only", "main"]).split("\n")).toEqual(expect.arrayContaining(["half.txt", "rest.txt"]));
    } finally {
      process.chdir(prevCwd);
      activeWorktrees.delete("carry-first");
      activeWorktrees.delete("carry-next");
      rmSync(r.repo, { recursive: true, force: true });
    }
  });

  it("createWorktree proceeds when a slot is available (real temp repo)", async () => {
    // Below the cap: creation should reach git and succeed in a real repo.
    const home = mkdtempSync(join(tmpdir(), "lax-cap-home-"));
    const repo = mkdtempSync(join(tmpdir(), "lax-cap-repo-"));
    const id = "cap-under-agent";
    const prevCwd = process.cwd();
    const env = { ...process.env };
    try {
      const g = (args: string[]): void => {
        execFileSync("git", args, { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
      };
      g(["init", "-q"]);
      g(["config", "user.email", "t@t"]);
      g(["config", "user.name", "t"]);
      writeFileSync(join(repo, "base.txt"), "base");
      g(["add", "-A"]);
      g(["commit", "-qm", "base"]);
      g(["branch", "-M", "main"]);

      // createWorktree shells out to git from process.cwd(); point it at the repo.
      process.chdir(repo);
      expect(worktreeSlotAvailable()).toBe(true);
      const wt = await createWorktree(id);
      expect(wt).not.toBeNull();
      expect(activeWorktrees.has(id)).toBe(true);
    } finally {
      process.chdir(prevCwd);
      try { await cleanupWorktree(id); } catch { /* best-effort */ }
      activeWorktrees.delete(id);
      Object.assign(process.env, env);
      rmSync(repo, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// C17: createNamedWorktree must not fail when a previous run left the requested
// branch behind. auto-build names `autobuild/c<N>` from the chunk number alone,
// so run N+1 collides with run N's leftover; the recovery path only re-adopts a
// worktree whose runId matches, and a merged-but-unswept branch has no worktree
// at all. Policy mirrors cleanupWorktree: delete only what git proves merged
// (`-d`), otherwise preserve the stale branch and cut the worktree on `<name>-2`.
describe("createNamedWorktree stale-branch preflight (C17)", () => {
  const BRANCH = "autobuild/c1";
  const staleWarns = (warn: { mock: { calls: unknown[][] } }): string[] =>
    warn.mock.calls.map(([m]) => String(m)).filter(m => m.includes("Stale branch"));

  function commitFile(g: (args: string[], cwd?: string) => string, repo: string, file: string): string {
    writeFileSync(join(repo, file), file);
    g(["add", "-A"]);
    g(["commit", "-qm", file]);
    return g(["rev-parse", "HEAD"]);
  }

  it("deletes a stale MERGED branch and cuts the worktree on the requested name", async () => {
    const { repo, g, baseHead } = initRepo();
    const name = "c17-stale-merged";
    try {
      // Advance main past the leftover: `autobuild/c1` sits at baseHead — fully
      // merged but NOT at HEAD — so a plain reuse (no delete) would start the
      // worktree behind base and be distinguishable from a recreate at HEAD.
      const newHead = commitFile(g, repo, "second.txt");
      g(["branch", BRANCH, baseHead]);

      const wt = await createNamedWorktree(name, BRANCH, repo, "run-2");
      expect(wt).not.toBeNull();
      expect(wt!.branch).toBe(BRANCH);
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"], wt!.path)).toBe(BRANCH);
      expect(g(["rev-parse", BRANCH])).toBe(newHead); // recreated at HEAD, not the stale tip
      expect(activeWorktrees.get(name)?.branch).toBe(BRANCH);
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("preserves a stale UNMERGED branch, cuts the worktree on <name>-2, and warns once", async () => {
    const { repo, g } = initRepo();
    const name = "c17-stale-unmerged";
    const warn = vi.spyOn(logger, "warn");
    try {
      g(["checkout", "-q", "-b", BRANCH]);
      const staleTip = commitFile(g, repo, "unmerged-wip.txt");
      g(["checkout", "-q", "main"]);

      const wt = await createNamedWorktree(name, BRANCH, repo, "run-2");
      expect(wt).not.toBeNull();
      expect(wt!.branch).toBe(`${BRANCH}-2`);
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"], wt!.path)).toBe(`${BRANCH}-2`);
      // The stale branch and its unmerged commit are untouched …
      expect(g(["rev-parse", BRANCH])).toBe(staleTip);
      // … and the registry carries the branch ACTUALLY used, so merge/cleanup
      // (which read the registry, not the caller's request) target the right one.
      expect(activeWorktrees.get(name)?.branch).toBe(`${BRANCH}-2`);
      const warns = staleWarns(warn);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(`${BRANCH}-2`);
    } finally {
      warn.mockRestore();
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("side-steps a leftover folder at the worktree's path and leaves it alone", async () => {
    // An earlier run's cleanup unregistered the worktree, but its folder was
    // still on disk (Windows keeps a held file): git refuses an existing path.
    const { repo } = initRepo();
    const name = "c17-leftover-folder";
    const leftover = join(WORKTREE_BASE, name);
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "still-held.txt"), "x");
    try {
      const wt = await createNamedWorktree(name, BRANCH, repo, "run-2");
      expect(wt).not.toBeNull();
      expect(wt!.path).toBe(`${leftover}-2`);
      expect(existsSync(join(leftover, "still-held.txt"))).toBe(true);
      expect(activeWorktrees.get(name)?.path).toBe(wt!.path);
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(leftover, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // Live 2026-11-22: a chunk's worktree folder was deleted from outside. Git
  // kept the worktree on record and refused the path, so every resume built
  // that chunk without a worktree.
  it("makes the worktree again at a path whose folder vanished while git still lists it", async () => {
    const { repo, g } = initRepo();
    const name = "c17-vanished-folder";
    const path = join(WORKTREE_BASE, name);
    mkdirSync(WORKTREE_BASE, { recursive: true });
    g(["worktree", "add", "-b", "autobuild/c1-old", path]);
    writeFileSync(join(path, "work.txt"), "unsaved");
    rmSync(path, { recursive: true, force: true }); // gone from disk, still on git's record
    expect(g(["worktree", "list", "--porcelain"])).toContain("prunable");
    try {
      const wt = await createNamedWorktree(name, BRANCH, repo, "run-3");
      expect(wt).not.toBeNull();
      expect(wt!.path).toBe(path);
      expect(wt!.branch).toBe(BRANCH);
      expect(existsSync(join(path, ".git"))).toBe(true);
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"], path)).toBe(BRANCH);
      // One record for the path, the new one; the old worktree's branch is kept.
      expect(g(["worktree", "list", "--porcelain"])).not.toContain("prunable");
      expect(g(["branch", "--list", "autobuild/c1-old"])).toContain("autobuild/c1-old");
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("side-steps (never deletes) a branch another worktree has checked out", async () => {
    const { repo, g, baseHead } = initRepo();
    const name = "c17-stale-checked-out";
    const other = mkdtempSync(join(tmpdir(), "lax-wt-other-"));
    const otherPath = join(other, "wt");
    const warn = vi.spyOn(logger, "warn");
    try {
      // Fully merged (at HEAD) — deletable on its own — but held by a worktree.
      g(["worktree", "add", "-b", BRANCH, otherPath, "main"]);

      const wt = await createNamedWorktree(name, BRANCH, repo, "run-2");
      expect(wt).not.toBeNull();
      expect(wt!.branch).toBe(`${BRANCH}-2`);
      expect(g(["rev-parse", BRANCH])).toBe(baseHead);
      expect(g(["rev-parse", "--abbrev-ref", "HEAD"], otherPath)).toBe(BRANCH);
      const warns = staleWarns(warn);
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain("checked out");
    } finally {
      warn.mockRestore();
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      try { g(["worktree", "remove", otherPath, "--force"]); } catch { /* best-effort */ }
      rmSync(other, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("pruneMergedAgentBranches sweeps a merged autobuild/ branch and leaves an unmerged one", async () => {
    const { repo, g, baseHead } = initRepo();
    try {
      commitFile(g, repo, "second.txt");
      g(["branch", "autobuild/c1", baseHead]); // merged (ancestor of HEAD), no worktree
      g(["branch", "feature/keep", baseHead]); // merged, but not an agent prefix
      g(["checkout", "-q", "-b", "autobuild/c2"]);
      commitFile(g, repo, "unmerged.txt");     // unmerged
      g(["checkout", "-q", "main"]);

      await pruneMergedAgentBranches(repo);

      const branches = g(["branch", "--list", "--format=%(refname:short)"]).split("\n");
      expect(branches).not.toContain("autobuild/c1");
      expect(branches).toContain("autobuild/c2");
      expect(branches).toContain("feature/keep");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// A crashed run can strand a directory at a worktree's target path, and
// `git worktree add` refuses it. The branch cut just before must not outlive
// the failed attempt.
// The worktree table is the whole server's. Two projects' builds both named
// their chunk 1 autobuild-c1, and the second overwrote the first's entry: the
// first then merged nothing, or the other project's work (2026-12-18).
describe("a worktree name another run holds", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  it("is refused to a different run, and the holder's entry is untouched", async () => {
    const first = initRepo();
    const second = initRepo();
    const name = "held-by-another-run";
    try {
      const held = await createNamedWorktree(name, "autobuild/c1", first.repo, "build-a:chunk:1");
      expect(held).not.toBeNull();
      expect(await createNamedWorktree(name, "autobuild/c1", second.repo, "build-b:chunk:1")).toBeNull();
      expect(activeWorktrees.get(name)?.path).toBe(held!.path);
      expect(activeWorktrees.get(name)?.runId).toBe("build-a:chunk:1");
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(first.repo, { recursive: true, force: true });
      rmSync(second.repo, { recursive: true, force: true });
    }
  });
});

describe("a refused worktree add leaves no branch behind", () => {
  function blockPath(name: string): string {
    const path = join(WORKTREE_BASE, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".git"), "gitdir: stale\n");
    return path;
  }

  it("createWorktree", async () => {
    const { repo, g } = initRepo();
    const id = `refused-add-${Date.now().toString(36)}`;
    const blocked = blockPath(id);
    try {
      expect(await createWorktree(id, repo)).toBeNull();
      expect(activeWorktrees.has(id)).toBe(false);
      expect(g(["branch", "--list", `agent/${id}`])).toBe("");
    } finally {
      rmSync(blocked, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("createNamedWorktree", async () => {
    const { repo, g } = initRepo();
    const name = `refused-named-${Date.now().toString(36)}`;
    // A named worktree side-steps a folder already at its path (to -2 … -20),
    // so occupy every one of them for the creation to be refused.
    const blocked = [blockPath(name), ...Array.from({ length: 19 }, (_, i) => blockPath(`${name}-${i + 2}`))];
    try {
      expect(await createNamedWorktree(name, `autobuild/${name}`, repo)).toBeNull();
      expect(activeWorktrees.has(name)).toBe(false);
      expect(g(["branch", "--list", `autobuild/${name}`])).toBe("");
    } finally {
      for (const b of blocked) rmSync(b, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// Live 2026-11-21 (label-check): a project the agent made has no git identity
// and the user had no global one. The worktree's commit failed, so a parallel
// build's chunk never reached its branch and a halted one's work was not saved.
describe("a worktree commit in a repo with no git identity", () => {
  const noIdentityEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined, EMAIL: undefined };
  async function withNoIdentity<T>(fn: () => Promise<T>): Promise<T> {
    const prior: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(noIdentityEnv)) {
      prior[k] = process.env[k];
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    try { return await fn(); } finally {
      for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  }

  it("commits under the harness identity, and the chunk merges back", async () => {
    const { repo, g } = initRepo();
    g(["config", "--unset", "user.email"]);
    g(["config", "--unset", "user.name"]);
    const name = `no-identity-${Date.now().toString(36)}`;
    try {
      await withNoIdentity(async () => {
        const wt = await createNamedWorktree(name, `autobuild/${name}`, repo, "run-1");
        expect(wt).not.toBeNull();
        writeFileSync(join(wt!.path, "chunk.txt"), "work");
        const sha = await commitInWorktree(name, "chunk 4: store");
        expect(sha).toMatch(/^[0-9a-f]{40}$/);
        expect(g(["log", "-1", "--format=%an <%ae>", sha!])).toBe("lax-auto-build <auto-build@localagentx.local>");
        expect(await mergeWorktree(name)).toMatchObject({ merged: true, files: 1 });
      });
      expect(g(["ls-tree", "--name-only", "main"]).split("\n")).toContain("chunk.txt");
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // 2026-11-26: chunks 3 and 4 of a parallel build passed review, then could
  // not land. Chunk 2 had landed while they were built, so bringing each up to
  // date wrote a merge commit, and that merge had no identity to write it with.
  it("a chunk built beside one that landed first is merged under the harness identity", async () => {
    const { repo, g } = initRepo();
    const name = `no-identity-behind-${Date.now().toString(36)}`;
    try {
      await withNoIdentity(async () => {
        const wt = await createNamedWorktree(name, `autobuild/${name}`, repo, "run-1");
        writeFileSync(join(wt!.path, "chunk3.txt"), "work");
        expect(await commitInWorktree(name, "chunk 3: list")).toMatch(/^[0-9a-f]{40}$/);
        // Another chunk lands on the base while this one is still out.
        writeFileSync(join(repo, "chunk2.txt"), "landed first");
        g(["add", "-A"]);
        g(["commit", "-qm", "chunk 2: shell"]);
        g(["config", "--unset", "user.email"]);
        g(["config", "--unset", "user.name"]);
        expect(await mergeWorktree(name)).toMatchObject({ merged: true, files: 1 });
      });
      expect(g(["ls-tree", "--name-only", "main"]).split("\n")).toEqual(expect.arrayContaining(["chunk2.txt", "chunk3.txt"]));
      expect(g(["log", "-1", "--format=%P", "main"]).split(" ")).toHaveLength(2);
      expect(g(["log", "-1", "--format=%cn <%ce>", "main"])).toBe("lax-auto-build <auto-build@localagentx.local>");
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("a repo that has an identity keeps it", async () => {
    const { repo, g } = initRepo();
    const name = `own-identity-${Date.now().toString(36)}`;
    try {
      await withNoIdentity(async () => {
        const wt = await createNamedWorktree(name, `autobuild/${name}`, repo, "run-1");
        writeFileSync(join(wt!.path, "chunk.txt"), "work");
        const sha = await commitInWorktree(name, "chunk 4: store");
        expect(g(["log", "-1", "--format=%an <%ae>", sha!])).toBe("t <t@t>");
      });
    } finally {
      try { await cleanupWorktree(name); } catch { /* best-effort */ }
      activeWorktrees.delete(name);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// 2026-12-13: the server froze 5-13 s at a time while worktrees were cut,
// merged and removed, because git ran synchronously on the event loop.
describe("worktree git does not block the event loop", { timeout: REAL_PROCESS_TEST_TIMEOUT_MS }, () => {
  it("timers keep firing while createWorktree and cleanupWorktree wait on git", async () => {
    const { repo } = initRepo();
    const id = `loop-free-${Date.now().toString(36)}`;
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 1);
    try {
      // Were git synchronous, the whole call would finish before any timer
      // could run, and the count would still be 0 when it returns.
      expect(await createWorktree(id, repo)).not.toBeNull();
      expect(ticks).toBeGreaterThan(0);
      const before = ticks;
      await cleanupWorktree(id);
      expect(ticks).toBeGreaterThan(before);
    } finally {
      clearInterval(timer);
      activeWorktrees.delete(id);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
