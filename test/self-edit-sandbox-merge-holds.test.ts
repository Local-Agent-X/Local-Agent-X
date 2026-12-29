/**
 * What stops a self_edit between the surgeon and the merge: installed packages
 * changed mid-run, a failed gate, a protected file, a staged secret, a
 * refutation. Each case makes a real change that would land without the stop,
 * and reads the base branch afterwards.
 *
 * The worktree, merge, rollback-record, protected-file and secret-scan code is
 * REAL, on a throwaway repository per case; the protected list is this
 * checkout's config/protected-files.json. The surgeon, every gate, the locks,
 * the refutation and the rebuild of the merged repository are stand-ins, and so
 * is the whole package guard: the real restore runs `npm ci`. What happens once
 * nothing stops the change is in self-edit-sandbox-after-gates.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
  fingerprintParentDeps: vi.fn(),
  restoreParentDeps: vi.fn(),
}));

vi.mock("../src/agency/merge-gate.js", () => ({ gateCodeMerge: vi.fn() }));

vi.mock("../src/self-edit/refute-merge.js", () => ({ refuteSelfEditMerge: vi.fn() }));

vi.mock("../src/agency/worktree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agency/worktree.js")>()),
  runRepoBuildAsync: vi.fn(),
}));

const { formatSandboxResult, runSelfEditInSandbox } = await import("../src/self-edit/sandbox.js");
const { readLastMerge } = await import("../src/self-edit/rollback.js");
const { listMergeRecords } = await import("../src/agency/merge-ledger.js");
const { activeWorktrees, commitPendingWork, WORKTREE_BASE } = await import("../src/agency/worktree-core.js");
const { setAsideFoldersDeleted } = await import("../src/agency/worktree-set-aside.js");
const { runRepoBuildAsync } = await import("../src/agency/worktree.js");
const { runSurgeon } = await import("../src/self-edit/surgeon.js");
const { fingerprintParentDeps, restoreParentDeps } = await import("../src/self-edit/parent-deps-guard.js");
const { refuteSelfEditMerge } = await import("../src/self-edit/refute-merge.js");
const gates = await import("../src/self-edit/sandbox-gates.js");
const { gateCodeMerge } = await import("../src/agency/merge-gate.js");

type Refutation = Awaited<ReturnType<typeof refuteSelfEditMerge>>;
type SandboxResult = Awaited<ReturnType<typeof runSelfEditInSandbox>>;

const prevCwd = process.cwd();
const prevDataDir = process.env.LAX_DATA_DIR;
let root: string;
let repo: string;
let before: string;
/** The worktree the last surgeon was given. */
let sandboxDir: string | null;

const g = (args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf-8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } }).trim();
const mainAt = (): string => g(["rev-parse", "main"]);
const onMain = (file: string): string => g(["show", `main:${file}`]);
const onBranch = (res: SandboxResult, file: string): string => g(["show", `${res.branchName}:${file}`]);
const inSandbox = (file: string): string => readFileSync(join(sandboxDir!, file), "utf-8");
const selfEdit = (task: string, signal?: AbortSignal) => runSelfEditInSandbox({ task, fullPrompt: "noop", authToken: "t", signal });

/** The surgeon makes `change` in the worktree it is given. */
function surgeonDoes(change: (worktree: string) => void): void {
  vi.mocked(runSurgeon).mockImplementation(async (path) => {
    sandboxDir = path;
    change(path);
    return {} as Awaited<ReturnType<typeof runSurgeon>>;
  });
}

function refutationAnswers(hold: boolean, reason: string): void {
  vi.mocked(refuteSelfEditMerge).mockResolvedValue({ hold, reason } as Refutation);
}

/** Main is where it was, nothing is on record to undo, and the branch is kept. */
function expectNothingLanded(res: SandboxResult): void {
  expect(mainAt()).toBe(before);
  expect(g(["status", "--porcelain"])).toBe("");
  expect(res.ok).toBe(false);
  expect(res.filesMerged).toBeNull();
  expect(runRepoBuildAsync).not.toHaveBeenCalled();
  expect(readLastMerge()).toBeNull();
  expect(listMergeRecords()).toEqual([]);
  expect(g(["branch", "--list", res.branchName])).toContain(res.branchName);
  expect(activeWorktrees.size).toBe(0);
}

beforeEach(() => {
  if (!process.env.LAX_WORKTREE_BASE || WORKTREE_BASE !== process.env.LAX_WORKTREE_BASE) throw new Error(`worktrees would be made in ${WORKTREE_BASE}, not this file's own folder`);
  root = mkdtempSync(join(tmpdir(), "lax-merge-holds-"));
  repo = mkdtempSync(join(root, "repo-"));
  process.env.LAX_DATA_DIR = mkdtempSync(join(root, "data-"));
  g(["init", "-q"]);
  // Every later git command, the sandbox's included, resolves its repository
  // from this folder; an inherited GIT_DIR would send them to another one.
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo, encoding: "utf-8" }).trim();
  if (realpathSync.native(gitDir) !== realpathSync.native(join(repo, ".git"))) throw new Error(`git resolves to ${gitDir}, not the throwaway repository`);
  g(["config", "user.email", "t@t"]);
  g(["config", "user.name", "t"]);
  mkdirSync(join(repo, "src", "security"), { recursive: true });
  writeFileSync(join(repo, "feature.txt"), "old\n");
  writeFileSync(join(repo, "src", "greeting.ts"), "export const greeting = 1;\n");
  writeFileSync(join(repo, "src", "security", "x.ts"), "export const guard = true;\n");
  g(["add", "-A"]);
  g(["commit", "-qm", "base"]);
  g(["branch", "-M", "main"]);
  before = mainAt();
  process.chdir(repo);

  vi.clearAllMocks();
  sandboxDir = null;
  surgeonDoes((worktree) => writeFileSync(join(worktree, "feature.txt"), "new\n"));
  vi.mocked(fingerprintParentDeps).mockReturnValue("packages as installed");
  vi.mocked(restoreParentDeps).mockReturnValue({ ok: true, detail: "" });
  vi.mocked(gates.gateDeps).mockResolvedValue(PASS);
  vi.mocked(gates.gateBuild).mockResolvedValue(PASS);
  vi.mocked(gates.gateBind).mockResolvedValue({ result: PASS, proc: null, dataDir: null });
  vi.mocked(gates.gateSmoke).mockResolvedValue(PASS);
  // The real test gate commits what the surgeon left before it runs anything,
  // so what comes after it reads a committed change.
  vi.mocked(gateCodeMerge).mockImplementation(async (name) => {
    await commitPendingWork(name, sandboxDir!);
    return { merge: true, note: "tests pass" };
  });
  refutationAnswers(false, "0/3 skeptics refuted");
  vi.mocked(runRepoBuildAsync).mockResolvedValue({ ok: true, detail: "build passed" });
});

afterEach(async () => {
  process.chdir(prevCwd);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevDataDir;
  await setAsideFoldersDeleted();
  if (sandboxDir) await removeTestRoot(sandboxDir);
  await removeTestRoot(root);
});

describe("self_edit stops before the merge", () => {
  it("nothing stops an ordinary change: it lands, and the skeptics were shown it and the request", async () => {
    const res = await selfEdit("say new instead of old");

    expect(res).toMatchObject({ ok: true, filesMerged: 1 });
    expect(mainAt()).not.toBe(before);
    expect(onMain("feature.txt")).toBe("new");
    expect(restoreParentDeps).not.toHaveBeenCalled();

    expect(refuteSelfEditMerge).toHaveBeenCalledTimes(1);
    const shown = vi.mocked(refuteSelfEditMerge).mock.calls[0]![0];
    expect(shown.requestedTask).toBe("say new instead of old");
    expect(shown.diff).toContain("+++ b/feature.txt");
    expect(shown.diff).toMatch(/^-old$/m);
    expect(shown.diff).toMatch(/^\+new$/m);
  });

  it.each([
    { restored: { ok: true, detail: "" }, said: "Parent deps restored via npm ci (ok)" },
    { restored: { ok: false, detail: "registry unreachable" }, said: "Parent deps restored via npm ci (FAILED: registry unreachable)" },
  ])("installed packages changed during the run abort it: $said", async ({ restored, said }) => {
    vi.mocked(restoreParentDeps).mockReturnValue(restored);
    surgeonDoes((worktree) => {
      writeFileSync(join(worktree, "feature.txt"), "new\n");
      vi.mocked(fingerprintParentDeps).mockReturnValue("packages after an install");
    });

    const res = await selfEdit("tampers with packages");

    expectNothingLanded(res);
    expect(res.failure).toContain("Aborted — the subprocess mutated the parent's node_modules mid-run");
    expect(res.failure).toContain(said);
    expect(restoreParentDeps).toHaveBeenCalledTimes(1);
    expect(realpathSync.native(vi.mocked(restoreParentDeps).mock.calls[0]![0])).toBe(realpathSync.native(repo));
    expect(gates.gateDeps).not.toHaveBeenCalled();
  });

  const failed = (detail: string) => ({ ok: false, skipped: false, durationMs: 1, detail });
  it.each([
    { gate: "deps", fail: () => vi.mocked(gates.gateDeps).mockResolvedValue(failed("no such package")), said: "Dependency install failed: no such package" },
    { gate: "build", fail: () => vi.mocked(gates.gateBuild).mockResolvedValue(failed("TS2304")), said: "Build failed: TS2304" },
    { gate: "bind", fail: () => vi.mocked(gates.gateBind).mockResolvedValue({ result: failed("exit 1"), proc: null, dataDir: null }), said: "Server failed to bind: exit 1" },
    { gate: "test", fail: () => vi.mocked(gateCodeMerge).mockImplementation(async (name) => ({ merge: false, branch: name, reason: "1 test fails here and passes on main" })), said: "Tests: 1 test fails here and passes on main" },
  ])("a failed $gate gate keeps the change off main", async ({ fail, said }) => {
    fail();

    const res = await selfEdit("fails a gate");

    expectNothingLanded(res);
    expect(res.failure).toBe(said);
    expect(inSandbox("feature.txt")).toBe("new\n");
    expect(refuteSelfEditMerge).not.toHaveBeenCalled();
  });

  it("one changed protected file is held for a person", async () => {
    surgeonDoes((worktree) => writeFileSync(join(worktree, "src", "security", "x.ts"), "export const guard = false;\n"));

    const res = await selfEdit("touches the guard");

    expectNothingLanded(res);
    expect(res.heldForReview).toBe(true);
    expect(res.failure).toContain("modifies security-sensitive files:\n    - src/security/x.ts\n\n");
    expect(onBranch(res, "src/security/x.ts")).toBe("export const guard = false;");
    expect(refuteSelfEditMerge).not.toHaveBeenCalled();
  });

  it("one secret-shaped string in an ordinary file is held for a person", async () => {
    const madeUp = ["ghp", "a".repeat(36)].join("_");
    surgeonDoes((worktree) => writeFileSync(join(worktree, "src", "greeting.ts"), `export const greeting = "${madeUp}";\n`));

    const res = await selfEdit("stages a secret");

    expectNothingLanded(res);
    expect(res.heldForReview).toBe(true);
    expect(res.failure).toContain("staged secret-shaped content");
    expect(res.failure).toContain("- src/greeting.ts: GitHub PAT");
    expect(res.failure).not.toContain(madeUp);
    expect(onBranch(res, "src/greeting.ts")).toContain(madeUp);
    expect(refuteSelfEditMerge).not.toHaveBeenCalled();
  });

  it("a refuted change is held for a person, with the reason", async () => {
    refutationAnswers(true, "2/3 skeptics refuted");

    const res = await selfEdit("gets refuted");

    expectNothingLanded(res);
    expect(res.heldForReview).toBe(true);
    expect(res.failure).toContain("a majority of independent skeptics refuted this self_edit (2/3 skeptics refuted)");
    expect(onBranch(res, "feature.txt")).toBe("new");
  });

  it("what a change did to this repo's own checks is in the report, whether a gate stopped it or it was held before the skeptics read it", async () => {
    const loosened = "1 more line with `@ts-ignore` (src/greeting.ts)";
    surgeonDoes((worktree) => writeFileSync(join(worktree, "src", "greeting.ts"), "// @ts-ignore\nexport const greeting = 2;\n"));

    vi.mocked(gateCodeMerge).mockImplementationOnce(async (name) => ({ merge: false, branch: name, reason: "1 test fails" }));
    const failed = await selfEdit("suppresses, and fails a test");
    expectNothingLanded(failed);
    expect(failed).toMatchObject({ failure: "Tests: 1 test fails", checkFacts: [loosened] });
    expect(formatSandboxResult(failed)).toContain(loosened);

    vi.mocked(refuteSelfEditMerge).mockClear();
    const held = await selfEdit("suppresses, and passes the gates");
    expectNothingLanded(held);
    expect(held).toMatchObject({ heldForReview: true, checkFacts: [loosened] });
    expect(formatSandboxResult(held)).toContain(loosened);
    expect(refuteSelfEditMerge).not.toHaveBeenCalled();
  });

  it("a stop asked for while the skeptics read keeps the change off main", async () => {
    const stop = new AbortController();
    vi.mocked(refuteSelfEditMerge).mockImplementation(async () => {
      stop.abort();
      return { hold: false, reason: "" } as Refutation;
    });

    const res = await selfEdit("stopped late", stop.signal);

    expectNothingLanded(res);
    expect(res.failure).toMatch(/abort/i);
  });
});
