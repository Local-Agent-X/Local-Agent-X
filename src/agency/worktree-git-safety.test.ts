import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { branchesBeingCut, git, gitAsync, GIT_OUTPUT_CAP, WORKTREE_BASE } from "./worktree-core.js";
import { reapAppOwnWorktrees } from "./worktree-boot-sweep.js";
import { composeGitArgs, GIT_SAFETY_ARGS, gitExecutable, gitSafeCmd, realGitBeside } from "../git-safety.js";

// ── Fixtures ────────────────────────────────────────────────────────────────
const roots: string[] = [];

const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
function run(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_SYSTEM: nullDevice },
  }).trim();
}

/** Init a real repo with one commit on main. */
function initRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "lax-gitsafety-"));
  roots.push(root);
  const repo = join(root, "repo");
  mkdirSync(repo);
  run(repo, ["init", "-q"]);
  run(repo, ["config", "user.email", "gitsafety@test.invalid"]);
  run(repo, ["config", "user.name", "Git Safety Test"]);
  writeFileSync(join(repo, "base.txt"), "base\n");
  run(repo, ["add", "base.txt"]);
  run(repo, ["commit", "-q", "-m", "base"]);
  run(repo, ["branch", "-M", "main"]);
  return repo;
}

/** A directory NOT under WORKTREE_BASE — stands in for a user's sibling worktree. */
function foreignDir(): string {
  const root = mkdtempSync(join(tmpdir(), "lax-gitsafety-foreign-"));
  roots.push(root);
  return join(root, "wt");
}

function worktreeCount(repo: string): number {
  return run(repo, ["worktree", "list", "--porcelain"])
    .split("\n").filter(l => l.startsWith("worktree ")).length;
}

function norm(p: string): string {
  const real = realpathSync.native(p);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

afterEach(() => {
  // Retry for what is outside the test's control (a scanner briefly opening a
  // fresh file on Windows). A git still running in the repo is not one of
  // those: gitAsync settles only once git is gone (the overflow test).
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

// ── Layer 3: every git invocation carries -c gc.auto=0 ───────────────────────
describe("git safety flags", () => {
  it("composeGitArgs prepends -c gc.auto=0 to array and string commands", () => {
    expect(GIT_SAFETY_ARGS).toEqual([
      "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`,
      "-c", "core.quotePath=false",
    ]);
    expect(composeGitArgs(["worktree", "prune"])).toEqual([...GIT_SAFETY_ARGS, "worktree", "prune"]);
    expect(composeGitArgs("status --porcelain")).toEqual([...GIT_SAFETY_ARGS, "status", "--porcelain"]);
  });

  it("git() actually runs with gc.auto disabled", () => {
    const repo = initRepo();
    // The repo never sets gc.auto, so a bare `git config --get gc.auto` would
    // exit 1 (throw). It returns "0" ONLY because git() injects -c gc.auto=0 for
    // the invocation — the belt-and-suspenders that stops auto-gc pruning a
    // shared object store. Fails before the fix (git ran without the flag).
    expect(git(["config", "--get", "gc.auto"], repo)).toBe("0");
    // A commit does not start the background `git maintenance run --auto`,
    // which costs a process start (~60 ms on Windows) and, with auto-gc off,
    // has nothing to do.
    expect(git(["config", "--get", "maintenance.auto"], repo)).toBe("false");
  });
});

// ── gitAsync: the non-blocking twin must be indistinguishable from git() ─────
describe("gitAsync", () => {
  it("returns the same value as git(), with the same safety flags", async () => {
    const repo = initRepo();
    expect(await gitAsync(["config", "--get", "gc.auto"], repo)).toBe("0");
    expect(await gitAsync(["rev-parse", "HEAD"], repo)).toBe(git(["rev-parse", "HEAD"], repo));
    expect(await gitAsync("rev-parse HEAD", repo)).toBe(git("rev-parse HEAD", repo));
  });

  it("runs against the passed cwd, not process.cwd()", async () => {
    const repo = initRepo();
    expect(norm(await gitAsync(["rev-parse", "--show-toplevel"], repo))).toBe(norm(repo));
  });

  it("decodes multi-byte output that straddles a pipe-chunk boundary", async () => {
    const repo = initRepo();
    // A 3-byte character repeated: a 64 KiB pipe read ends at byte 65536, and
    // 65536 % 3 === 1, so the FIRST chunk boundary lands mid-character. Decoding
    // each Buffer independently (`stdout += chunk`) turns that character into
    // U+FFFD and every byte offset after it shifts — silent corruption of data
    // getMergeDeltaDiff/getMergeDeltaFiles then PARSE. git() decodes the whole
    // buffer at once and is correct; the async twin must match it exactly.
    const text = "漢".repeat(200_000); // ~600 KB, well under git()'s 1 MiB maxBuffer
    writeFileSync(join(repo, "wide.txt"), text);
    run(repo, ["add", "wide.txt"]);
    run(repo, ["commit", "-q", "-m", "wide"]);

    const viaAsync = await gitAsync(["show", "HEAD:wide.txt"], repo);
    expect(viaAsync).not.toContain("�");
    expect(viaAsync.length).toBe(text.length);
    expect(viaAsync).toBe(git(["show", "HEAD:wide.txt"], repo));
  }, 60_000);

  it("rejects instead of buffering without bound when output blows the cap", async () => {
    const repo = initRepo();
    // Sync git() is capped by execFileSync's 1 MiB maxBuffer — it throws
    // ENOBUFS rather than growing forever. The async twin must stay bounded
    // too: getMergeDeltaDiff can ask for a multi-MB diff, and an unbounded
    // accumulator is a memory risk on exactly that call. Over the cap must be
    // an ERROR, never a silent truncation, because callers parse this output.
    writeFileSync(join(repo, "huge.bin"), "a".repeat(GIT_OUTPUT_CAP + 1024 * 1024));
    run(repo, ["add", "huge.bin"]);
    run(repo, ["commit", "-q", "-m", "huge"]);
    await expect(gitAsync(["show", "HEAD:huge.bin"], repo)).rejects.toThrow(/exceeded .* cap/);
    // The rejection comes only once git is gone. On Windows the real git runs
    // under a launcher; killing the launcher alone left it streaming inside the
    // repo, so the folder could not be removed (EPERM) — no retries here.
    expect(() => rmSync(dirname(repo), { recursive: true, force: true })).not.toThrow();
  }, 120_000);

  it("rejects with the same `git <cmd> failed: <stderr>` shape as git()", async () => {
    const repo = initRepo();
    const bad = ["rev-parse", "--verify", "no-such-ref"];
    let syncMessage = "";
    try { git(bad, repo); } catch (e) { syncMessage = (e as Error).message; }
    expect(syncMessage).toMatch(/^git rev-parse --verify no-such-ref failed: /);
    await expect(gitAsync(bad, repo)).rejects.toThrow(/^git rev-parse --verify no-such-ref failed: /);
  });

  it("lets the loop breathe across back-to-back calls; git() does not", async () => {
    const repo = initRepo();
    // The shape every worktree op has: several git invocations in a row with
    // nothing between them. Synchronously that is dead air for their sum.
    // Counted in loop turns (one setImmediate per iteration), not timer ticks:
    // six fast rev-parses can finish inside a 5ms interval and score 0.
    const turnsDuring = async (run: () => unknown): Promise<number> => {
      let turns = 0;
      let immediate = setImmediate(function turn() { turns++; immediate = setImmediate(turn); });
      try { await run(); } finally { clearImmediate(immediate); }
      return turns;
    };
    const asyncTurns = await turnsDuring(async () => {
      for (let i = 0; i < 6; i++) await gitAsync(["rev-parse", "HEAD"], repo);
    });
    const syncTurns = await turnsDuring(() => {
      for (let i = 0; i < 6; i++) git(["rev-parse", "HEAD"], repo);
    });
    expect(asyncTurns).toBeGreaterThan(0);
    expect(syncTurns).toBe(0);
  });
});

// ── git(): an over-limit or timed-out call leaves no git behind ──────────────
describe("git() limits", () => {
  it("throws at its timeout, and nothing git started is left when it does", () => {
    const repo = initRepo();
    // git waits on a checkout filter that outlives the 30 s limit and runs a
    // native program in the repo, as git-lfs does.
    // execFileSync kills its own child and nothing under it. On Windows that
    // child was Git for Windows' launcher, and the real git ran on in the repo;
    // with the real git killed, the filter's program still ran there. Either way
    // the folder could not be removed (EPERM) — no retries here. The output
    // limit cannot stand in for the timeout: past maxBuffer a git that is
    // writing dies on the closed pipe anyway, and a filter that floods the pipe
    // has processes of its own dying in the repo right then.
    const node = JSON.stringify(process.execPath.replace(/\\/g, "/"));
    run(repo, ["checkout", "-q", "-b", "slow-filter"]);
    writeFileSync(join(repo, "filtered.txt"), "x\n");
    run(repo, ["add", "filtered.txt"]);
    run(repo, ["commit", "-q", "-m", "filtered"]);
    run(repo, ["checkout", "-q", "main"]);
    writeFileSync(join(repo, ".git", "info", "attributes"), "filtered.txt filter=slow\n");
    run(repo, ["config", "filter.slow.smudge", `${node} -e "setTimeout(()=>{},45000)"`]);
    expect(() => git(["checkout", "-q", "slow-filter"], repo)).toThrow(/^git checkout -q slow-filter failed: .*ETIMEDOUT/);
    expect(() => rmSync(dirname(repo), { recursive: true, force: true })).not.toThrow();
  }, 120_000);
});

// ── gitExecutable: the runners spawn the real git, not a launcher ─────────────
describe("gitExecutable", () => {
  it("finds <prefix>/bin/git.exe from <prefix>/libexec/git-core, else nothing", () => {
    const root = mkdtempSync(join(tmpdir(), "lax-gitsafety-prefix-"));
    roots.push(root);
    const execPath = join(root, "mingw64", "libexec", "git-core");
    mkdirSync(execPath, { recursive: true });
    expect(realGitBeside(execPath)).toBeNull();
    mkdirSync(join(root, "mingw64", "bin"));
    writeFileSync(join(root, "mingw64", "bin", "git.exe"), "");
    expect(realGitBeside(execPath)).toBe(join(root, "mingw64", "bin", "git.exe"));
  });

  it.skipIf(process.platform !== "win32")("is, on Windows, the git beside git's own exec path", () => {
    const real = realGitBeside(run(tmpdir(), ["--exec-path"]));
    expect(real).not.toBeNull();
    expect(gitExecutable()).toBe(real);
    expect(execFileSync(gitExecutable(), ["--version"], { encoding: "utf-8" })).toMatch(/^git version /);
  });

  it("is spawned synchronously only by execGitSync: no sync runner of its own", () => {
    // A sync runner's timeout or maxBuffer kills its own child only. One that
    // spawns `git` by name leaves the real git running on Windows, and one that
    // spawns the real git itself leaves the hooks it ran; execGitSync handles
    // both. The other call is gitExecutable's own --exec-path lookup.
    const src = join(dirname(fileURLToPath(import.meta.url)), "..");
    const sourceFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(path);
      return entry.isFile() && path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
    });
    const bare = sourceFiles(src).flatMap((path) =>
      [...readFileSync(path, "utf-8").matchAll(/\b(?:execFileSync|spawnSync)\(\s*(?:["'`]git["'`]|gitExecutable\(\))/g)]
        .map(() => relative(src, path).replace(/\\/g, "/")));
    expect(bare).toEqual(["git-safety.ts", "git-safety.ts"]);
  });
});

// ── Layer 1: git() never silently uses process.cwd() ─────────────────────────
describe("git() explicit cwd", () => {
  it("runs against the passed cwd, not process.cwd()", () => {
    const repo = initRepo();
    expect(norm(repo)).not.toBe(norm(process.cwd()));
    expect(norm(git(["rev-parse", "--show-toplevel"], repo))).toBe(norm(repo));
  });
});

// ── Layer 2: the boot sweep never mutates a user's live checkout ──────────────
describe("boot sweep repo scoping", () => {
  it("does NOT repo-global-prune a live dev checkout", async () => {
    const repo = initRepo();
    const foreign = foreignDir();
    run(repo, ["worktree", "add", "-q", "-b", "feature/y", foreign, "main"]);
    // Delete the worktree dir so it is prunable — an unguarded `git worktree
    // prune` would de-register it. There are now 2 registrations (main + foreign).
    rmSync(foreign, { recursive: true, force: true });
    expect(worktreeCount(repo)).toBe(2);

    await reapAppOwnWorktrees(repo);

    // The guard saw a worktree outside WORKTREE_BASE and skipped the prune —
    // the user's registration survives. Before the fix the prune ran and this
    // would drop to 1.
    expect(worktreeCount(repo)).toBe(2);
  });

  it("DOES prune the app's own orphan worktree under WORKTREE_BASE", async () => {
    const repo = initRepo();
    mkdirSync(WORKTREE_BASE, { recursive: true });
    const own = join(WORKTREE_BASE, `gitsafety-own-${process.pid}-${Date.now()}`);
    run(repo, ["worktree", "add", "-q", "-b", "agent/own", own, "main"]);
    rmSync(own, { recursive: true, force: true }); // prunable orphan
    expect(worktreeCount(repo)).toBe(2);

    await reapAppOwnWorktrees(repo);

    // Every linked worktree belongs to WORKTREE_BASE → safe → the app reaps its
    // own orphan registration.
    expect(worktreeCount(repo)).toBe(1);
    expect(existsSync(own)).toBe(false);
  });

  // A dev checkout always has worktrees of its own elsewhere. The sweep used
  // to skip everything on such a repo, so the app's leftovers piled up there.
  it("reaps the app's own vanished record beside a user's vanished one, and only that", async () => {
    const repo = initRepo();
    const foreign = foreignDir();
    run(repo, ["worktree", "add", "-q", "-b", "feature/z", foreign, "main"]);
    rmSync(foreign, { recursive: true, force: true });
    mkdirSync(WORKTREE_BASE, { recursive: true });
    const own = join(WORKTREE_BASE, `gitsafety-mixed-${process.pid}-${Date.now()}`);
    run(repo, ["worktree", "add", "-q", "-b", "agent/mixed", own, "main"]);
    rmSync(own, { recursive: true, force: true });
    expect(worktreeCount(repo)).toBe(3);

    await reapAppOwnWorktrees(repo);

    const left = run(repo, ["worktree", "list", "--porcelain"]);
    expect(worktreeCount(repo)).toBe(2);
    expect(left).not.toContain("gitsafety-mixed");
  });

  it("keeps a locked record of the app's own vanished worktree, as git prune does", async () => {
    const repo = initRepo();
    mkdirSync(WORKTREE_BASE, { recursive: true });
    const own = join(WORKTREE_BASE, `gitsafety-locked-${process.pid}-${Date.now()}`);
    run(repo, ["worktree", "add", "-q", "--lock", "-b", "agent/locked", own, "main"]);
    rmSync(own, { recursive: true, force: true });

    await reapAppOwnWorktrees(repo);

    expect(worktreeCount(repo)).toBe(2);
  });

  it("deletes merged agent branches on a repo that also hosts a user's worktree", async () => {
    const repo = initRepo();
    run(repo, ["worktree", "add", "-q", "-b", "feature/live", foreignDir(), "main"]);
    run(repo, ["branch", "agent/merged-one", "main"]);
    run(repo, ["branch", "improve/not-ours", "main"]);
    run(repo, ["checkout", "-q", "-b", "agent/unmerged", "main"]);
    writeFileSync(join(repo, "work.txt"), "work\n");
    run(repo, ["add", "work.txt"]);
    run(repo, ["commit", "-q", "-m", "work"]);
    run(repo, ["checkout", "-q", "main"]);

    await reapAppOwnWorktrees(repo);

    const branches = run(repo, ["branch", "--format=%(refname:short)"]).split("\n").map(b => b.trim());
    expect(branches).not.toContain("agent/merged-one");
    expect(branches).toEqual(expect.arrayContaining(["agent/unmerged", "improve/not-ours", "feature/live", "main"]));
  });

  it("passes over a branch whose worktree is still being added", async () => {
    const repo = initRepo();
    run(repo, ["branch", "agent/being-cut", "main"]);
    branchesBeingCut.add("agent/being-cut");
    try { await reapAppOwnWorktrees(repo); } finally { branchesBeingCut.delete("agent/being-cut"); }
    expect(run(repo, ["branch", "--list", "agent/being-cut"])).toContain("agent/being-cut");
  });
});

// ── Layer 3: update pipeline git commands carry -c gc.auto=0 ──────────────────
describe("update-pipeline gitSafeCmd", () => {
  it("injects -c gc.auto=0 into fetch / merge / commit, leaves npm alone", () => {
    const git = `git -c gc.auto=0 -c maintenance.auto=false -c core.fsmonitor=false -c core.hooksPath=${devNull} -c core.quotePath=false`;
    expect(gitSafeCmd("git fetch origin main --quiet")).toBe(`${git} fetch origin main --quiet`);
    expect(gitSafeCmd("git merge origin/main --no-edit")).toBe(`${git} merge origin/main --no-edit`);
    expect(gitSafeCmd("git commit -m msg")).toBe(`${git} commit -m msg`);
    expect(gitSafeCmd("git rev-parse HEAD")).toBe(`${git} rev-parse HEAD`);
    expect(gitSafeCmd("npm install")).toBe("npm install");
  });
});

// A git command that writes a commit fails on a repo with no identity, which
// is every project the agent makes when git runs as the Windows cage's account.
// The fallback was written site by site, and the one merge without it stopped
// a parallel build (2026-11-26). So the sites are counted: a `commit`, or a
// `merge` that can write one, is spelled out only where the fallback is.
describe("every git command that writes a commit carries the identity fallback", () => {
  const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const at = join(dir, e.name);
    // sync/ runs its own git with an identity in its environment (sync/git-auth.ts gitCredentialEnv).
    if (e.isDirectory()) return e.name === "vendor" || e.name === "node_modules" || e.name === "sync" ? [] : sources(at);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") && !e.name.endsWith(".d.ts") ? [at] : [];
  });
  // git(["commit"...]) / gitAsync / gitRun / execGitSync, as an array or one string.
  const WRITES = /\b(?:git|gitAsync|gitRun|execGitSync)\(\s*(?:\[\s*)?["'`](?:commit|merge|revert|cherry-pick)(?=["'`\s])[^\n]*/g;
  const writesNoCommit = (call: string) => /--ff-only|--abort/.test(call);

  it("none is called bare", () => {
    const bare = sources(SRC).flatMap((file) =>
      (readFileSync(file, "utf-8").match(WRITES) ?? []).filter((call) => !writesNoCommit(call)).map((call) => `${relative(SRC, file).replace(/\\/g, "/")}: ${call.slice(0, 80)}`));
    expect(bare).toEqual([]);
  });

  it("the scan sees a bare one", () => {
    const sample = [
      'git(["merge", wt.baseBranch, "--no-edit"], wt.path);',
      'git("merge --abort", wt.path);',
      'git(["merge", "--ff-only", b], root);',
      'gitAsync(["commit", "-m", m], cwd);',
      'git(["merge-base", "--is-ancestor", a, b], root);',
    ].join("\n");
    expect((sample.match(WRITES) ?? []).filter((c) => !writesNoCommit(c))).toHaveLength(2);
  });
});
