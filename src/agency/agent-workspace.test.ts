import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecurityLayer } from "../security/layer/layer-core.js";
import { sessionWorkRootOf } from "../workspace/paths.js";
import { AgentWorkspaceError, planWorkDir, provisionAgentWorkspace, readerWorkspace, releaseAgentWorkspace } from "./agent-workspace.js";
import { cleanupWorktree } from "./worktree.js";
import { scratchFolderFor } from "./run-folders.js";

// Pin a confined sandbox so the delegated-shell gate's OS-containment half is
// deterministic on any host; the worktree half is what these tests exercise.
const sandbox = vi.hoisted(() => ({ status: {} as Record<string, unknown> }));
vi.mock("../sandbox/index.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, getSandboxStatus: () => sandbox.status };
});
beforeEach(() => {
  sandbox.status = {
    selectedMode: "guarded", effectiveMode: "guarded", confined: true,
    unconfinedHostAcknowledged: false,
    delegatedShellAllowed: true, apiShellAllowed: true,
  };
});

const BASE = realpathSync(mkdtempSync(join(tmpdir(), "lax-agent-ws-")));
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

const roots = {
  workspace: join(BASE, "lax", "workspace"),
  lax: join(BASE, "lax"),
  home: join(BASE, "home"),
};
mkdirSync(roots.workspace, { recursive: true });
mkdirSync(join(roots.lax, "src"), { recursive: true });
mkdirSync(join(roots.home, ".ssh"), { recursive: true });

function gitRepo(dir: string): string {
  mkdirSync(join(dir, "app"), { recursive: true });
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  writeFileSync(join(dir, "README.md"), "x\n");
  g("add", ".");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  return dir;
}

describe("planWorkDir — what a task's folder becomes", () => {
  it("creates a new folder name under the workspace", () => {
    const plan = planWorkDir("apps/crm", roots);
    expect(plan).toEqual({ kind: "folder", path: join(roots.workspace, "apps", "crm") });
    expect(existsSync(join(roots.workspace, "apps", "crm"))).toBe(true);
  });

  it("isolates a git repo as a repo, keeping the subfolder the task named", () => {
    const repo = gitRepo(join(BASE, "user-repo"));
    expect(planWorkDir(repo, roots)).toEqual({ kind: "repo", repoRoot: repo, subdir: "" });
    expect(planWorkDir(join(repo, "app"), roots)).toEqual({ kind: "repo", repoRoot: repo, subdir: "app" });
  });

  it("uses a plain existing folder as the work root", () => {
    const dir = join(BASE, "plain");
    mkdirSync(dir);
    expect(planWorkDir(dir, roots)).toEqual({ kind: "folder", path: dir });
  });

  it("refuses roots, home, the whole workspace, LAX's source, secrets, and missing outside folders", () => {
    for (const bad of ["/", roots.home, "~", roots.workspace, join(roots.lax, "src"), join(roots.home, ".ssh"), join(BASE, "nope")]) {
      expect(() => planWorkDir(bad, roots), bad).toThrow(AgentWorkspaceError);
    }
  });
});

describe("provisionAgentWorkspace — a spawned agent can run commands where it was sent", () => {
  const bash = (sec: SecurityLayer, sessionId: string) =>
    sec.evaluate({ toolName: "bash", args: { command: "git status" }, sessionId, callContext: "delegated" });

  // Live failure: a release worker sent to another repo got no worktree (the
  // only kind made was of LAX's own checkout) and every command was denied.
  it("a git repo gets its own worktree, registered under the run's session", async () => {
    const repo = gitRepo(join(BASE, "release-repo"));
    const sec = new SecurityLayer(roots.workspace, "common");
    const session = "agent-run-repo";
    expect(bash(sec, session).allowed).toBe(false);

    // The worktree lands under the shared system temp base, so a fixed id left
    // there by a killed run would block every later run's `git worktree add`.
    const agentId = `ws-test-repo-${randomBytes(4).toString("hex")}`;
    const ws = await provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workDir: join(repo, "app") });
    try {
      expect(ws.worktree).not.toBeNull();
      expect(ws.workRoot).toBe(join(ws.worktree!.path, "app"));
      expect(sessionWorkRootOf(session)).toBe(ws.workRoot);
      expect(bash(sec, session).allowed).toBe(true);
    } finally {
      releaseAgentWorkspace(ws, sec, session);
      await cleanupWorktree(agentId);
    }
    expect(sessionWorkRootOf(session)).toBeUndefined();
    expect(bash(sec, session).allowed).toBe(false);
  });

  // A worker carrying on from one that was cancelled, failed or interrupted
  // starts from its kept branch and is told so; a name that is not a worker
  // branch of the repo is refused, never a silent fresh start.
  it("a run carrying on from a kept worker branch starts with its commits, and only from one", async () => {
    const repo = gitRepo(join(BASE, "carry-repo"));
    execFileSync("git", ["branch", "agent/field-agent-old"], { cwd: repo, stdio: "ignore" });
    const sec = new SecurityLayer(roots.workspace, "unrestricted");
    const session = "agent-run-carry";
    const agentId = `ws-test-carry-${randomBytes(4).toString("hex")}`;
    await expect(provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workDir: repo, continueBranch: "main" }))
      .rejects.toThrow(AgentWorkspaceError);
    await expect(provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workDir: repo, continueBranch: "agent/field-agent-gone" }))
      .rejects.toThrow(/no branch agent\/field-agent-gone/);
    const ws = await provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workDir: repo, continueBranch: "agent/field-agent-old" });
    try {
      expect(ws.promptBlock).toContain("carries on from agent/field-agent-old");
    } finally {
      releaseAgentWorkspace(ws, sec, session);
      await cleanupWorktree(agentId);
    }
  });

  // The worktree used to anchor relative paths only: in unrestricted mode an
  // absolute path, a cd or a git -C wrote straight into the user's checkout
  // (audit 2026-10-25). The fence refuses that and survives into a forked
  // worker through the persisted runtime surface.
  it("a git repo's worktree fences the repo it was cut from: read it, change only the worktree", async () => {
    const repo = gitRepo(join(BASE, "fenced-repo"));
    const sec = new SecurityLayer(roots.workspace, "unrestricted");
    const session = "agent-run-fenced";
    const agentId = `ws-test-fence-${randomBytes(4).toString("hex")}`;
    const ws = await provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workDir: repo });
    const call = (layer: SecurityLayer, toolName: string, args: Record<string, unknown>) =>
      layer.evaluate({ toolName, args, sessionId: session, callContext: "delegated" });
    try {
      const wt = ws.worktree!.path;
      const intoRepo = call(sec, "write", { path: join(repo, "README.md"), content: "y\n" });
      expect(intoRepo.allowed).toBe(false);
      expect(intoRepo.reason).toContain(join(wt, "README.md"));
      expect(call(sec, "write", { path: join(wt, "README.md"), content: "y\n" }).allowed).toBe(true);
      expect(call(sec, "bash", { command: `cd "${repo}" && git commit -am wip` }).allowed).toBe(false);
      expect(call(sec, "bash", { command: `git -C "${repo}" log --oneline` }).allowed).toBe(true);
      expect(call(sec, "process_start", { command: "npm run dev", cwd: repo }).allowed).toBe(false);

      // A resumed op runs in a child process: the fence comes back from the surface.
      const resumed = new SecurityLayer(roots.workspace, "unrestricted");
      const identity = sec.runtimeIdentity(session);
      resumed.restoreAllowedPaths(identity.allowedPaths);
      resumed.restoreFences(identity.fences);
      expect(call(resumed, "write", { path: join(repo, "README.md"), content: "y\n" }).allowed).toBe(false);
    } finally {
      releaseAgentWorkspace(ws, sec, session);
      await cleanupWorktree(agentId);
    }
    expect(sec.fenceOf(session)).toBeUndefined();
  });

  // The auto-build chunk skeptic: it writes throwaway probe tests and must not
  // change the code it reviews (label-check, 2026-11-23: with no write at all it
  // could only trace the code by hand).
  it("a work root with writesOnlyUnder: the file tools write only there, the shell still runs the project's tests", async () => {
    const project = join(BASE, "reviewed-project");
    mkdirSync(join(project, "src"), { recursive: true });
    const probes = join(project, ".skeptic");
    const sec = new SecurityLayer(roots.workspace, "common");
    const session = "agent-run-skeptic";
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-skeptic", runSessionId: session, security: sec, requiresWorktree: false, workRoot: project, writesOnlyUnder: probes });
    const call = (toolName: string, args: Record<string, unknown>) => sec.evaluate({ toolName, args, sessionId: session, callContext: "delegated" });
    try {
      expect(existsSync(probes)).toBe(true);
      expect(call("write", { path: join(probes, "probe.test.ts"), content: "it('x', () => {});" }).allowed).toBe(true);
      const refused = call("write", { path: join(project, "src", "match.ts"), content: "export {};" });
      expect(refused.allowed).toBe(false);
      expect(refused.reason).toContain("write files only in");
      expect(call("edit", { path: join(project, "src", "match.ts"), old_string: "a", new_string: "b" }).allowed).toBe(false);
      expect(call("bash", { command: `cd ${JSON.stringify(project)} && npx jest .skeptic/probe.test.ts` }).allowed).toBe(true);
    } finally {
      releaseAgentWorkspace(ws, sec, session);
    }
    expect(sec.fenceOf(session)).toBeUndefined();
  });

  // A scheduled job's folder is where it saves, not a fence on what it reads:
  // the prompt says so, and the gate agrees for a file its task names elsewhere
  // in the workspace. Without the option a work root keeps its strict wording.
  it("a work root the run may read beyond: told to save there and open named files where they are", async () => {
    const mission = join(roots.workspace, "missions", "insta-grid-day-5");
    const elsewhere = join(roots.workspace, "insta-closing-grid");
    mkdirSync(mission, { recursive: true });
    mkdirSync(elsewhere, { recursive: true });
    const image = join(elsewhere, "day5.png");
    writeFileSync(image, "png");
    const sec = new SecurityLayer(roots.workspace, "common");
    const session = "cron-job-reads-beyond";
    const ws = await provisionAgentWorkspace({ agentId: "cron-job", runSessionId: session, security: sec, requiresWorktree: false, workRoot: mission, readsBeyondWorkRoot: true });
    try {
      expect(ws.promptBlock).toContain(`Your work folder: ${mission.replace(/\\/g, "/")}`);
      expect(ws.promptBlock).toContain("Save the files you make here.");
      expect(ws.promptBlock).not.toContain("Do not read or write anywhere else");
      expect(sec.evaluate({ toolName: "read", args: { path: image }, sessionId: session, callContext: "cron" }).allowed).toBe(true);
    } finally {
      releaseAgentWorkspace(ws, sec, session);
    }
    const strict = await provisionAgentWorkspace({ agentId: "worker", runSessionId: "agent-run-strict", security: sec, requiresWorktree: false, workRoot: mission });
    expect(strict.promptBlock).toContain("Do not read or write anywhere else");
    releaseAgentWorkspace(strict, sec, "agent-run-strict");
  });

  // A reviewer's own worktree merged back into the repo with no gate (worker
  // parity, gap 16). It reads the checkout where it is and writes only its scratch.
  it("a reader of a repo reads it in place, writes only its own scratch outside it, and makes no worktree", async () => {
    const repo = gitRepo(join(BASE, "reviewed-repo"));
    writeFileSync(join(repo, "app", "pending.ts"), "uncommitted\n");
    const reader = readerWorkspace(join(repo, "app"), roots)!;
    expect(reader.workRoot).toBe(join(repo, "app"));
    expect(reader.writesOnlyUnder.startsWith(repo)).toBe(false);
    expect(readerWorkspace(join(roots.workspace, "notes-folder"), roots)).toBeNull();

    const sec = new SecurityLayer(roots.workspace, "common");
    const session = "agent-run-reader";
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-reader", runSessionId: session, security: sec, requiresWorktree: false, ...reader });
    try {
      expect(ws.worktree).toBeNull();
      expect(ws.promptBlock).toContain(`You change nothing in it. Files you make (notes, probes, a report) go in your own folder, which is cleared a week after the run: ${reader.writesOnlyUnder.replace(/\\/g, "/")}`);
      const write = (path: string) => sec.evaluate({ toolName: "write", args: { path, content: "x" }, sessionId: session, callContext: "delegated" });
      expect(write(join(repo, "app", "pending.ts")).allowed).toBe(false);
      expect(write(join(reader.writesOnlyUnder, "notes.md")).allowed).toBe(true);
      const read = sec.evaluate({ toolName: "read", args: { path: join(repo, "app", "pending.ts") }, sessionId: session, callContext: "delegated" });
      expect(read.allowed).toBe(true);
    } finally {
      releaseAgentWorkspace(ws, sec, session);
    }
    // Left empty, its scratch goes with the run; with a file in it, it waits out its week.
    expect(existsSync(reader.writesOnlyUnder)).toBe(false);
    const noted = readerWorkspace(join(repo, "app"), roots)!;
    const again = await provisionAgentWorkspace({ agentId: "ws-test-reader-2", runSessionId: "agent-run-reader-2", security: sec, requiresWorktree: false, ...noted });
    writeFileSync(join(noted.writesOnlyUnder, "notes.md"), "found it");
    releaseAgentWorkspace(again, sec, "agent-run-reader-2");
    expect(existsSync(join(noted.writesOnlyUnder, "notes.md"))).toBe(true);
    rmSync(noted.writesOnlyUnder, { recursive: true, force: true });
  });

  // The project's AGENTS.md reached a code chat and no worker.
  it("a worker reads the project's AGENTS.md, as a code chat does, and nothing when there is none", async () => {
    const dir = join(BASE, "ruled-project");
    mkdirSync(dir);
    writeFileSync(join(dir, "AGENTS.md"), "Run `make check` before you report.");
    const sec = new SecurityLayer(roots.workspace, "common");
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-rules", runSessionId: "agent-run-rules", security: sec, requiresWorktree: false, workRoot: dir });
    expect(ws.promptBlock).toContain("## Project rules (AGENTS.md)");
    expect(ws.promptBlock).toContain("Run `make check` before you report.");
    releaseAgentWorkspace(ws, sec, "agent-run-rules");
    const bare = join(BASE, "bare-project");
    mkdirSync(bare);
    const none = await provisionAgentWorkspace({ agentId: "ws-test-bare", runSessionId: "agent-run-bare", security: sec, requiresWorktree: false, workRoot: bare });
    expect(none.promptBlock).not.toContain("Project rules");
    releaseAgentWorkspace(none, sec, "agent-run-bare");
  });

  it("a plain folder becomes the run's scoped work root", async () => {
    const dir = join(BASE, "plain-run");
    mkdirSync(dir);
    const sec = new SecurityLayer(roots.workspace, "common");
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-folder", runSessionId: "agent-run-folder", security: sec, requiresWorktree: false, workDir: dir });
    expect(ws).toMatchObject({ worktree: null, workRoot: dir });
    expect(bash(sec, "agent-run-folder").allowed).toBe(true);
    releaseAgentWorkspace(ws, sec, "agent-run-folder");
  });

  // A code worker (merge-gated) edited a plain folder in place: no gate, no undo.
  it("a merge-gated run on a plain folder works in a worktree of its mirror, never the folder", async () => {
    const dir = join(BASE, "plain-mirrored");
    mkdirSync(dir);
    writeFileSync(join(dir, "index.html"), "<p>hi</p>");
    const sec = new SecurityLayer(roots.workspace, "common");
    const agentId = `ws-test-mirror-${randomBytes(4).toString("hex")}`;
    const ws = await provisionAgentWorkspace({ agentId, runSessionId: "agent-run-mirror", security: sec, requiresWorktree: false, workDir: dir, mirrorFolder: true });
    try {
      expect(ws.worktree).not.toBeNull();
      expect(ws.workRoot).toBe(ws.worktree!.path);
      expect(existsSync(join(ws.workRoot!, "index.html"))).toBe(true);
      expect(existsSync(join(dir, ".git"))).toBe(false);
      expect(ws.promptBlock).toContain("isolated copy of");
    } finally {
      releaseAgentWorkspace(ws, sec, "agent-run-mirror");
      await cleanupWorktree(agentId);
    }
  });

  // Each run's folder was made under the workspace, among the user's own files
  // (2026-12-25): it is the harness's, so it lives in the temp directory, and
  // what the task asks for is sent to the workspace by name.
  it("no folder named: a scratch folder of the run's own outside the workspace, where bash runs; removed when left empty, kept when written to", async () => {
    const sec = new SecurityLayer(roots.workspace, "common");
    const session = "agent-run-scratch";
    const agentId = `ws-test-scratch-${randomBytes(4).toString("hex")}`;
    const ws = await provisionAgentWorkspace({ agentId, runSessionId: session, security: sec, requiresWorktree: false, workspace: roots.workspace });
    expect(ws.workRoot).toBe(scratchFolderFor("run", agentId));
    expect(ws.workRoot!.startsWith(roots.workspace)).toBe(false);
    expect(existsSync(ws.workRoot!)).toBe(true);
    expect(sessionWorkRootOf(session)).toBe(realpathSync(ws.workRoot!));
    expect(ws.promptBlock).toContain("Your own folder for this run");
    expect(ws.promptBlock).toContain(`A file the task asks you to produce (a report, an export) goes where the task says, or in the workspace: ${roots.workspace.replace(/\\/g, "/")}`);
    expect(bash(sec, session).allowed).toBe(true);
    const write = (path: string) => sec.evaluate({ toolName: "write", args: { path, content: "x" }, sessionId: session, callContext: "delegated" });
    expect(write(join(ws.workRoot!, "probe.mjs")).allowed).toBe(true);
    expect(write(join(roots.workspace, "report.md")).allowed).toBe(true);
    releaseAgentWorkspace(ws, sec, session);
    expect(existsSync(ws.workRoot!)).toBe(false);
    expect(bash(sec, session).allowed).toBe(false);

    const keptId = `ws-test-scratch-kept-${randomBytes(4).toString("hex")}`;
    const kept = await provisionAgentWorkspace({ agentId: keptId, runSessionId: "agent-run-scratch-kept", security: sec, requiresWorktree: false, workspace: roots.workspace });
    writeFileSync(join(kept.workRoot!, "notes.md"), "found it");
    releaseAgentWorkspace(kept, sec, "agent-run-scratch-kept");
    expect(existsSync(join(kept.workRoot!, "notes.md"))).toBe(true);
    rmSync(kept.workRoot!, { recursive: true, force: true });
  });

  // A campaign gave each worker a new folder name to start in and had it work
  // elsewhere by full path: 59 empty folders stayed in the workspace (2026-12-25).
  it("a work_dir name the harness had to make is removed when the run leaves it empty, and kept once something is in it", async () => {
    const sec = new SecurityLayer(roots.workspace, "common");
    const made = planWorkDir("campaign/scratch-B-1", roots);
    expect(made.kind).toBe("folder");
    const dir = join(roots.workspace, "campaign", "scratch-B-1");
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-made", runSessionId: "agent-run-made", security: sec, requiresWorktree: false, workDir: dir });
    expect(ws.workRoot).toBe(dir);
    releaseAgentWorkspace(ws, sec, "agent-run-made");
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(join(roots.workspace, "campaign"))).toBe(false);

    planWorkDir("campaign/scratch-B-2", roots);
    const used = join(roots.workspace, "campaign", "scratch-B-2");
    const wrote = await provisionAgentWorkspace({ agentId: "ws-test-made-2", runSessionId: "agent-run-made-2", security: sec, requiresWorktree: false, workDir: used });
    writeFileSync(join(used, "report.md"), "done");
    releaseAgentWorkspace(wrote, sec, "agent-run-made-2");
    expect(existsSync(join(used, "report.md"))).toBe(true);
  });

  it("a folder that was there before the run is never removed, empty or not", async () => {
    const dir = join(BASE, "owners-empty-folder");
    mkdirSync(dir);
    const sec = new SecurityLayer(roots.workspace, "common");
    const ws = await provisionAgentWorkspace({ agentId: "ws-test-owned", runSessionId: "agent-run-owned", security: sec, requiresWorktree: false, workDir: dir });
    releaseAgentWorkspace(ws, sec, "agent-run-owned");
    expect(existsSync(dir)).toBe(true);
  });

  it("refuses a folder it can't isolate before the run starts", async () => {
    const sec = new SecurityLayer(roots.workspace, "common");
    await expect(provisionAgentWorkspace({ agentId: "ws-test-bad", runSessionId: "agent-run-bad", security: sec, requiresWorktree: false, workDir: "/" }))
      .rejects.toThrow(/filesystem root/);
  });

  // A project initialized but not yet committed has no HEAD to branch from;
  // the refusal said only "(see the server log)", which the spawner can't read.
  it("a repo with no commit yet is refused with the reason and what to do", async () => {
    const dir = join(roots.workspace, "uncommitted");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
    const sec = new SecurityLayer(roots.workspace, "common");
    await expect(provisionAgentWorkspace({ agentId: "ws-test-nocommit", runSessionId: "agent-run-nocommit", security: sec, requiresWorktree: false, workDir: dir }))
      .rejects.toThrow(/no commit yet.*Commit first/);
  });
});
