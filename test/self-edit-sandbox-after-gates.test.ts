/**
 * What self_edit does to the base branch once the gates have spoken: a failed
 * chat check lands nothing, a merge that does not build is taken out again,
 * and a merge that stays is on record so a crash at the next start undoes it.
 *
 * The worktree, merge, revert and rollback-record code is REAL, on a throwaway
 * repository per case. The surgeon, every gate, the locks and the rebuild of
 * the merged repository (`runRepoBuildAsync`, which would run `npm run build`)
 * are stand-ins. The paths that end before a merge gate are in
 * self-edit-sandbox-slot-release.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTestRoot } from "./setup/leftover-temp-roots.js";

const PASS = { ok: true, skipped: false, durationMs: 1, detail: "" };

vi.mock("../src/self-edit/surgeon.js", () => ({
  runSurgeon: vi.fn(),
  formatSurgeonOutput: vi.fn(() => "surgeon output"),
}));

vi.mock("../src/self-edit/sandbox-gates.js", () => ({
  SKIPPED_GATE: { ok: false, skipped: true, durationMs: 0, detail: "skipped (earlier gate failed)" },
  gateDeps: vi.fn(),
  gateBuild: vi.fn(),
  gateBind: vi.fn(),
  gateSmoke: vi.fn(),
  killProbe: vi.fn(),
  BUILD_TIMEOUT_MS: 10 * 60_000,
}));

vi.mock("../src/self-edit/global-lock.js", () => ({
  acquireGlobalSelfEditLock: vi.fn(() => ({ acquired: true })),
  releaseGlobalSelfEditLock: vi.fn(),
  formatGlobalLockBusy: vi.fn(() => "busy"),
  isSelfEditLockHeldByLiveProcess: vi.fn(() => false),
}));

vi.mock("../src/self-edit/parent-deps-guard.js", () => ({
  fingerprintParentDeps: vi.fn(() => "stable-fingerprint"),
  restoreParentDeps: vi.fn(() => ({ ok: true, detail: "" })),
}));

vi.mock("../src/agency/merge-gate.js", () => ({ gateCodeMerge: vi.fn() }));

vi.mock("../src/self-edit/refute-merge.js", () => ({
  refuteSelfEditMerge: vi.fn(async () => ({ hold: false })),
}));

vi.mock("../src/agency/worktree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agency/worktree.js")>()),
  runRepoBuildAsync: vi.fn(),
}));

const { formatSandboxResult, runSelfEditInSandbox } = await import("../src/self-edit/sandbox.js");
const { readLastMerge, revertPendingMergeIfCrashed } = await import("../src/self-edit/rollback.js");
const { listMergeRecords } = await import("../src/agency/merge-ledger.js");
const { activeWorktrees, WORKTREE_BASE } = await import("../src/agency/worktree-core.js");
const { setAsideFoldersDeleted } = await import("../src/agency/worktree-set-aside.js");
const { runRepoBuildAsync } = await import("../src/agency/worktree.js");
const { runSurgeon } = await import("../src/self-edit/surgeon.js");
const gates = await import("../src/self-edit/sandbox-gates.js");
const { gateCodeMerge } = await import("../src/agency/merge-gate.js");

const prevCwd = process.cwd();
const prevDataDir = process.env.LAX_DATA_DIR;
let root: string;
let repo: string;
let before: string;
/** What the rebuild was asked to build: the repository, and main as it stood then. */
let rebuilds: Array<{ repoRoot: string; feature: string }>;

const g = (args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
const mainAt = (): string => g(["rev-parse", "main"]);
const featureOnMain = (): string => g(["show", "main:feature.txt"]);
const worktreeDir = (branch: string): string => join(WORKTREE_BASE, branch.split("/").join("-"));
const selfEdit = (task: string) => runSelfEditInSandbox({ task, fullPrompt: "noop", authToken: "t" });

function rebuildAnswers(ok: boolean, detail: string): void {
  vi.mocked(runRepoBuildAsync).mockImplementation(async (repoRoot) => {
    rebuilds.push({ repoRoot: realpathSync.native(repoRoot), feature: featureOnMain() });
    return { ok, detail };
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lax-after-gates-"));
  repo = mkdtempSync(join(root, "repo-"));
  process.env.LAX_DATA_DIR = mkdtempSync(join(root, "data-"));
  g(["init", "-q"]);
  // Every later git command, the sandbox's included, resolves its repository
  // from this folder; an inherited GIT_DIR would send them to another one.
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo, encoding: "utf-8" }).trim();
  if (realpathSync.native(gitDir) !== realpathSync.native(join(repo, ".git"))) throw new Error(`git resolves to ${gitDir}, not the throwaway repository`);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  writeFileSync(join(repo, "feature.txt"), "old\n");
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  g(["branch", "-M", "main"]);
  before = mainAt();
  process.chdir(repo);

  vi.clearAllMocks();
  rebuilds = [];
  rebuildAnswers(true, "build passed");
  vi.mocked(runSurgeon).mockImplementation(async (path) => {
    writeFileSync(join(path, "feature.txt"), "new\n");
    return {} as Awaited<ReturnType<typeof runSurgeon>>;
  });
  vi.mocked(gates.gateDeps).mockResolvedValue(PASS);
  vi.mocked(gates.gateBuild).mockResolvedValue(PASS);
  vi.mocked(gates.gateBind).mockResolvedValue({ result: PASS, proc: null, dataDir: null });
  vi.mocked(gates.gateSmoke).mockResolvedValue(PASS);
  vi.mocked(gateCodeMerge).mockResolvedValue({ merge: true, note: "tests pass" });
});

afterEach(async () => {
  process.chdir(prevCwd);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevDataDir;
  await setAsideFoldersDeleted();
  await removeTestRoot(root);
});

describe("self_edit after its gates", () => {
  it("a failed chat check lands nothing and keeps the branch and its files", async () => {
    vi.mocked(gates.gateSmoke).mockResolvedValue({ ok: false, skipped: false, durationMs: 1, detail: "chat answered 500" });

    const res = await selfEdit("smoke fails");

    expect(mainAt()).toBe(before);
    expect(featureOnMain()).toBe("old");
    expect(res.ok).toBe(false);
    expect(res.failure).toBe("Agent smoke test failed: chat answered 500");
    expect(res.gates.smoke.ok).toBe(false);
    expect(res.filesMerged).toBeNull();
    expect(gateCodeMerge).not.toHaveBeenCalled();
    expect(rebuilds).toEqual([]);

    const kept = worktreeDir(res.branchName);
    expect(g(["branch", "--list", res.branchName])).toContain(res.branchName);
    expect(readFileSync(join(kept, "feature.txt"), "utf-8")).toBe("new\n");
    expect(activeWorktrees.size).toBe(0);
    expect(readLastMerge()).toBeNull();
    expect(listMergeRecords()).toEqual([]);
    await removeTestRoot(kept);
  });

  it("a merge whose rebuild fails is taken out of main, reported, and not put on record", async () => {
    rebuildAnswers(false, "TS2304: cannot find name");

    const res = await selfEdit("rebuild fails");

    // The rebuild saw the change on main, so main went forward and came back.
    expect(rebuilds).toEqual([{ repoRoot: realpathSync.native(repo), feature: "new" }]);
    expect(mainAt()).toBe(before);
    expect(featureOnMain()).toBe("old");
    expect(readFileSync(join(repo, "feature.txt"), "utf-8").trim()).toBe("old");
    expect(res.ok).toBe(false);
    expect(res.failure).toBe("Merge reverted — post-merge build failed: TS2304: cannot find name");
    expect(res.filesMerged).toBeNull();
    expect(readLastMerge()).toBeNull();
    expect(listMergeRecords()).toEqual([]);
  });

  it("a change that suppressed a check is held, main untouched, and its report says so", async () => {
    vi.mocked(runSurgeon).mockImplementation(async (path) => {
      writeFileSync(join(path, "feature.ts"), "// @ts-ignore\nexport const f = 1;\n");
      return {} as Awaited<ReturnType<typeof runSurgeon>>;
    });
    const res = await selfEdit("suppresses");
    expect(res.checkFacts).toEqual(["1 more line with `@ts-ignore` (feature.ts)"]);
    expect(formatSandboxResult(res)).toContain("1 more line with `@ts-ignore` (feature.ts)");
    expect(res).toMatchObject({ ok: false, heldForReview: true, filesMerged: null });
    expect(formatSandboxResult(res)).toContain("[HELD] self_edit");
    expect(mainAt()).toBe(before);
    expect(rebuilds).toEqual([]);
    await removeTestRoot(worktreeDir(res.branchName));
  });

  it("a merge that builds stays on main, and a crash at the next start undoes it", async () => {
    const res = await selfEdit("lands");

    expect(res).toMatchObject({ ok: true, filesMerged: 1 });
    expect(res.failure).toBeUndefined();
    expect(formatSandboxResult(res)).toMatch(/^\[OK\] self_edit shipped/);
    expect(rebuilds).toEqual([{ repoRoot: realpathSync.native(repo), feature: "new" }]);
    const landed = mainAt();
    expect(landed).not.toBe(before);
    expect(featureOnMain()).toBe("new");
    expect(existsSync(worktreeDir(res.branchName))).toBe(false);

    const record = readLastMerge();
    expect(record).toMatchObject({ preSha: before, postSha: landed, baseBranch: "main", files: 1, bootPending: true });
    expect(realpathSync.native(record!.repoRoot)).toBe(realpathSync.native(repo));
    expect(listMergeRecords()).toMatchObject([{ agentId: record!.ledgerId, label: "self_edit: lands", before, after: landed }]);

    // The first start tries the merged code; the next one finds it never bound.
    expect(await revertPendingMergeIfCrashed()).toBeNull();
    expect(mainAt()).toBe(landed);
    expect(await revertPendingMergeIfCrashed()).toMatchObject({ reverted: true });
    expect(mainAt()).toBe(before);
    expect(featureOnMain()).toBe("old");
  });
});
