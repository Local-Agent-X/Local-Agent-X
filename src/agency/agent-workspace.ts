/**
 * Where a spawned agent works, decided before its run starts.
 *
 * A delegated agent may run shell only where it is isolated (see
 * security/layer/delegated-worktree-gate.ts). The old provisioning only ever
 * made a worktree of the repo LAX runs from — the wrong repo for work on a
 * user's project, and silently nothing on an install that is not a git
 * checkout — so a worker sent to ship another repo started with every command
 * denied. Isolation is provisioned automatically from the folder the task is
 * about (`workDir`), with no prompt:
 *   - a git repo → a fresh worktree of THAT repo, merged back when the run ends
 *   - a new name → a folder created under the workspace
 *   - another existing folder → that folder as the run's scoped work root
 *   - no folder at all → a scratch folder of the run's own, outside the
 *     folders the user works in (run-folders.ts)
 * A folder that cannot be a work root, or a required worktree that cannot be
 * made, fails the spawn with the reason instead of starting a crippled agent.
 *
 * Every folder made here for a run is taken away again when nothing was left
 * in it (run-folders.ts), wherever on disk it is.
 */
import { folderRepoFor, noteFolderLanding } from "./folder-repo.js";
import { projectAgentsMd } from "../context/project-agents-md.js";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
import { workspaceRoot } from "../config.js";
import { isSensitiveAttachmentPath } from "../data-lineage/index.js";
import { projectRoot, setSessionWorkRoot, clearSessionWorkRoot } from "../workspace/paths.js";
import { noteRunFinished } from "./finished-note.js";
import { recordClaims } from "./work-claims.js";
import type { SecurityLayer } from "../security/index.js";
import { git, gitAsync } from "./worktree-core.js";
import { createWorktree } from "./worktree-lifecycle.js";
import { dropEmptyScratch, holdRunFolder, makeRunFolder, releaseRunFolders, scratchFolderFor } from "./run-folders.js";

export class AgentWorkspaceError extends Error {
  override name = "AgentWorkspaceError";
}

/** What `planWorkDir` decided for a requested folder. */
export type WorkDirPlan =
  | { kind: "repo"; repoRoot: string; subdir: string }
  | { kind: "folder"; path: string };

export interface AgentWorkspace {
  /** The isolated worktree the run edits in, merged back when it ends. */
  worktree: { path: string; branch: string } | null;
  /** The folder relative paths and the shell anchor to, when one is set. */
  workRoot: string | null;
  /** A scratch folder made for this run (removed when it ends, if left empty). */
  scratch?: string;
  /** The run's file tools are fenced to a folder inside the work root (writesOnlyUnder). */
  writeFenced?: true;
  /** Prompt block telling the agent where it works. */
  promptBlock: string;
}

function inside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function realDir(p: string): string {
  return realpathSync.native(p);
}

/**
 * Validate the folder a task names and decide how to isolate it. A relative
 * name, or a missing folder under the workspace, is created there. Refuses
 * the filesystem root, the home folder, the workspace root itself, LAX's own
 * source (an agent that edits LAX gets its own isolated copy instead), and
 * secret/credential locations.
 */
export function planWorkDir(raw: string, roots = { workspace: workspaceRoot(), lax: projectRoot(), home: homedir() }): WorkDirPlan {
  const expanded = raw.trim().replace(/^~(?=$|[\\/])/, roots.home);
  if (!expanded) throw new AgentWorkspaceError("work_dir is empty");
  const workspace = existsSync(roots.workspace) ? realDir(roots.workspace) : resolve(roots.workspace);
  const target = isAbsolute(expanded) ? resolve(expanded) : resolve(workspace, expanded);
  if (!existsSync(target)) {
    if (!inside(target, workspace)) {
      throw new AgentWorkspaceError(`work_dir ${target} does not exist (only folders under the workspace, ${workspace}, are created automatically)`);
    }
    makeRunFolder(target);
  }
  if (!statSync(target).isDirectory()) throw new AgentWorkspaceError(`work_dir ${target} is not a folder`);
  const dir = realDir(target);
  const home = existsSync(roots.home) ? realDir(roots.home) : resolve(roots.home);
  const lax = existsSync(roots.lax) ? realDir(roots.lax) : resolve(roots.lax);

  if (dir === parse(dir).root) throw new AgentWorkspaceError("work_dir cannot be the filesystem root — name the project folder");
  if (dir === home) throw new AgentWorkspaceError("work_dir cannot be your whole home folder — name the project folder");
  if (dir === workspace) throw new AgentWorkspaceError("work_dir cannot be the whole workspace — name a folder inside it");
  if (inside(dir, lax) && !inside(dir, workspace)) {
    throw new AgentWorkspaceError("work_dir is inside Local Agent X's own source — spawn an agent that edits LAX; it gets an isolated copy");
  }
  // The directory-aware rule (credential stores, the LAX data dir outside its
  // workspace/uploads) — the file-shape read-taint check never flags a folder.
  if (isSensitiveAttachmentPath(dir)) {
    throw new AgentWorkspaceError(`work_dir ${dir} holds secrets or credentials`);
  }

  let top: string | null = null;
  try { top = realDir(git("rev-parse --show-toplevel", dir)); } catch { top = null; }
  // A folder inside LAX's own checkout (the workspace in a dev install) or a
  // dotfiles repo at home is not the project's repo — use the folder itself.
  if (top && top !== lax && top !== home && !inside(lax, top)) {
    return { kind: "repo", repoRoot: top, subdir: relative(top, dir) };
  }
  return { kind: "folder", path: dir };
}

function anchor(security: SecurityLayer, runSessionId: string, path: string): void {
  security.addAllowedPath(path, runSessionId);
  setSessionWorkRoot(runSessionId, path);
}

/**
 * Provision the run's workspace. Precedence: the task's `workDir` (a user
 * project), then a caller-sanctioned `workRoot` (auto-build chunk workers),
 * then the template's own LAX worktree. Registered under the run's session id
 * — the id the delegated-shell gate checks.
 */
export async function provisionAgentWorkspace(opts: ProvisionOpts): Promise<AgentWorkspace> {
  let ws: AgentWorkspace;
  try {
    ws = await provisionFolder(opts);
  } catch (e) {
    // A spawn refused after its folder was made leaves nothing behind.
    releaseRunFolders(opts.runSessionId);
    throw e;
  }
  declareTouches(ws, opts);
  // The project's own rules for agents changing it, as a code chat gets them
  // (context/project-agents-md.ts): every worker with a folder, a spawned
  // one and a build's builder and skeptic alike. No worker read them before.
  const rules = projectAgentsMd(ws.workRoot ?? undefined);
  if (rules) ws.promptBlock += `\n\n${rules}`;
  return ws;
}

interface ProvisionOpts {
  agentId: string;
  runSessionId: string;
  security: SecurityLayer;
  requiresWorktree: boolean;
  workDir?: string;
  workRoot?: string;
  /** With workRoot: the folder inside it the run's file tools may write
   *  (agents/types.ts InvokeOpts.writesOnlyUnder). */
  writesOnlyUnder?: string;
  /** With workRoot: the folder is where the run saves its work, not a limit on
   *  what it reads. A scheduled job opens the files its task names where they
   *  are, as far as the user's File Access setting reaches (cron-runner.ts).
   *  Live 2026-11-25/26: told "do not read anywhere else", a job refused the
   *  image its own task named and never tried the upload the gate allowed. */
  readsBeyondWorkRoot?: true;
  /** A plain folder (not a repo) is worked on as a mirror repo of LAX's own,
   *  whose merged work is copied back (folder-repo.ts): a merge-gated run's. */
  mirrorFolder?: true;
  /** The workspace a run with no folder is told to put the files it was asked
   *  for in (default: the configured one). */
  workspace?: string;
  /** Files or folders the run was started to change, relative to its work
   *  folder or absolute: claimed for it before it writes (work-claims.ts), so
   *  another agent writing there is told from the start. */
  touches?: readonly string[];
  /** A kept worker branch (agent/<id>) the run's own branch starts from: a
   *  worker carrying on from one that was cancelled, failed or interrupted,
   *  with every commit it made. Only where the run gets a worktree. */
  continueBranch?: string;
}

/** The run's declared area becomes its claim, held as a worker's from the
 *  moment it starts (ADR 0007 §1). */
function declareTouches(ws: AgentWorkspace, opts: ProvisionOpts): void {
  const root = ws.workRoot ?? ws.worktree?.path;
  if (!root || !opts.touches?.length) return;
  try {
    recordClaims({
      sessionId: opts.runSessionId, kind: "worker", source: "declared", fallbackRoot: root,
      paths: opts.touches.filter((p) => typeof p === "string" && p.trim() !== "").map((p) => (isAbsolute(p) ? p : join(root, p))),
    });
  } catch { /* coordination is best-effort: a run starts without its claim */ }
}

/** Why a worktree of `repoRoot` could not be made, in words the spawner can act
 *  on. A repo with no commit has no HEAD to branch from — a freshly
 *  initialized project spawned before its first commit (2026-11-24). */
export async function worktreeRefusal(repoRoot: string): Promise<string> {
  let hasCommit = true;
  try { await gitAsync("rev-parse --verify HEAD", repoRoot); } catch { hasCommit = false; }
  return hasCommit
    ? `could not create an isolated worktree of ${repoRoot} (see the server log)`
    : `could not create an isolated worktree of ${repoRoot}: the repository has no commit yet, so there is nothing to branch from. Commit first, then spawn the agent again.`;
}

/** The prompt block for a caller-sanctioned work root. A run that may read
 *  beyond it is told the folder is where its work goes, and that what it can
 *  open elsewhere is decided per call, so it tries instead of refusing itself. */
function readerPrompt(root: string, scratch: string): string {
  return `\n\n--- WORK FOLDER ---\nThe project: ${root}\nRead it where it is, uncommitted changes included; relative paths in file tools resolve against it. For bash, cd "${root}" first.\nYou change nothing in it. Files you make (notes, probes, a report) go in your own folder, which is cleared a week after the run: ${scratch}\n--- END WORK FOLDER ---\n`;
}

/**
 * A worker that reads a repo rather than changing it (review, research,
 * read-only): it reads the checkout where it is, as a reviewer has to see the
 * change it reviews, and its file tools write only to a scratch folder of its
 * own outside the repo. A worktree of its own used to merge back into the
 * repo's branch with no gate (worker parity audit, gap 16); nothing merges
 * now. Null when the folder is not a repo: that folder is the worker's own.
 */
export function readerWorkspace(workDir: string, roots?: Parameters<typeof planWorkDir>[1]): { workRoot: string; writesOnlyUnder: string } | null {
  const plan = planWorkDir(workDir, roots);
  if (plan.kind !== "repo") return null;
  return {
    workRoot: plan.subdir ? join(plan.repoRoot, plan.subdir) : plan.repoRoot,
    writesOnlyUnder: scratchFolderFor("reader", randomBytes(6).toString("hex")),
  };
}

function workRootPrompt(root: string, readsBeyond: boolean): string {
  if (!readsBeyond) {
    return `\n\n--- PROJECT ROOT ---\nAll your work happens under: ${root}\nRelative paths in file tools resolve against it. For bash, cd "${root}" first. Do not read or write anywhere else.\n--- END PROJECT ROOT ---\n`;
  }
  return `\n\n--- WORK FOLDER ---\nYour work folder: ${root}\nRelative paths in file tools resolve against it. For bash, cd "${root}" first. Save the files you make here.\nFiles the task names outside this folder (an image to upload, a document to read) you open where they are: what you may reach is decided when you make the call, so make it instead of assuming the file is off limits.\n--- END WORK FOLDER ---\n`;
}

/** A code worker on a plain folder: a worktree of the folder's mirror. */
async function provisionFolderMirror(agentId: string, runSessionId: string, security: SecurityLayer, folder: string): Promise<AgentWorkspace> {
  const repo = await folderRepoFor(folder);
  const worktree = await createWorktree(agentId, repo.repoRoot);
  if (!worktree) throw new AgentWorkspaceError(await worktreeRefusal(repo.repoRoot));
  noteFolderLanding(agentId, repo);
  security.addAllowedPath(worktree.path, runSessionId);
  security.fenceToWorktree(runSessionId, { worktree: worktree.path, repoRoot: resolve(worktree.repoRoot) });
  setSessionWorkRoot(runSessionId, worktree.path);
  return {
    worktree,
    workRoot: worktree.path,
    promptBlock: `\n\n--- WORK FOLDER ---\nYou work in an isolated copy of ${folder.replace(/\\/g, "/")} on branch ${worktree.branch}: ${worktree.path.replace(/\\/g, "/")}\nRelative paths and bash start here; work only here, never in the original folder. Commit your changes on this branch; when you finish they are checked and copied into ${folder.replace(/\\/g, "/")}.\n--- END WORK FOLDER ---\n`,
  };
}

async function provisionFolder(opts: ProvisionOpts): Promise<AgentWorkspace> {
  const { agentId, runSessionId, security } = opts;
  if (opts.workDir) {
    const plan = planWorkDir(opts.workDir);
    // Before anything waits: from here the folder is in use, if the harness made it.
    holdRunFolder(runSessionId, plan.kind === "repo" ? join(plan.repoRoot, plan.subdir) : plan.path);
    if (plan.kind === "repo") {
      const carry = await carryOnFrom(plan.repoRoot, opts.continueBranch);
      const worktree = await createWorktree(agentId, plan.repoRoot, carry);
      if (!worktree) throw new AgentWorkspaceError(await worktreeRefusal(plan.repoRoot));
      const root = plan.subdir ? join(worktree.path, plan.subdir) : worktree.path;
      security.addAllowedPath(worktree.path, runSessionId);
      security.fenceToWorktree(runSessionId, { worktree: worktree.path, repoRoot: resolve(worktree.repoRoot) });
      setSessionWorkRoot(runSessionId, root);
      return {
        worktree,
        workRoot: root,
        promptBlock: `\n\n--- WORK FOLDER ---\nYou work in an isolated git worktree of ${plan.repoRoot} on branch ${worktree.branch}: ${root.replace(/\\/g, "/")}\nRelative paths and bash start here. Commit your changes on this branch; they merge back into ${plan.repoRoot} when you finish.\n${carryOnNote(carry)}--- END WORK FOLDER ---\n`,
      };
    }
    if (opts.mirrorFolder) return provisionFolderMirror(agentId, runSessionId, security, plan.path);
    anchor(security, runSessionId, plan.path);
    return {
      worktree: null,
      workRoot: plan.path,
      promptBlock: `\n\n--- WORK FOLDER ---\nAll your work happens under: ${plan.path.replace(/\\/g, "/")}\nRelative paths and bash start here. Do not read or write anywhere else.\n--- END WORK FOLDER ---\n`,
    };
  }
  if (opts.workRoot) {
    anchor(security, runSessionId, opts.workRoot);
    if (opts.writesOnlyUnder) {
      mkdirSync(opts.writesOnlyUnder, { recursive: true });
      security.fenceToWorktree(runSessionId, { worktree: resolve(opts.writesOnlyUnder), repoRoot: resolve(opts.workRoot), filesOnly: true });
    }
    // A scratch outside the work root (a reader's, readerWorkspace below) is
    // the one place its files go.
    const scratch = opts.writesOnlyUnder && !inside(resolve(opts.writesOnlyUnder), resolve(opts.workRoot)) ? opts.writesOnlyUnder : null;
    if (scratch) security.addAllowedPath(scratch, runSessionId);
    return {
      worktree: null,
      workRoot: opts.workRoot,
      ...(opts.writesOnlyUnder ? { writeFenced: true as const } : {}),
      ...(scratch ? { scratch } : {}),
      promptBlock: scratch
        ? readerPrompt(opts.workRoot.replace(/\\/g, "/"), scratch.replace(/\\/g, "/"))
        : workRootPrompt(opts.workRoot.replace(/\\/g, "/"), opts.readsBeyondWorkRoot === true),
    };
  }
  if (opts.requiresWorktree) {
    const carry = await carryOnFrom(process.cwd(), opts.continueBranch);
    const worktree = await createWorktree(agentId, undefined, carry);
    if (!worktree) {
      throw new AgentWorkspaceError("could not create an isolated worktree of Local Agent X's source (is it running from a git checkout?) — without one this agent cannot run commands");
    }
    security.addAllowedPath(worktree.path, runSessionId);
    security.fenceToWorktree(runSessionId, { worktree: worktree.path, repoRoot: resolve(worktree.repoRoot) });
    return {
      worktree,
      workRoot: null,
      promptBlock: `\n\n--- WORKTREE ---\nYou are in an isolated git worktree at: ${worktree.path}\nCode changes: cd here first. Output files (reports, exports) go to ${workspaceRoot()}/ (worktree gets cleaned up).\n${carryOnNote(carry)}--- END WORKTREE ---\n`,
    };
  }
  // No folder named: a scratch folder of the run's own, the same anchor a
  // scheduled job gets (its missions folder). Without one the prompt promised
  // bash and the delegated-shell gate refused every call. It was made under
  // the workspace, where each run left one in the user's own files; what the
  // task asks the run to produce still goes there, by name.
  const scratch = scratchFolderFor("run", agentId);
  mkdirSync(scratch, { recursive: true });
  anchor(security, runSessionId, scratch);
  const keep = (opts.workspace ?? workspaceRoot()).replace(/\\/g, "/");
  return {
    worktree: null,
    workRoot: scratch,
    scratch,
    promptBlock: `\n\n--- WORK FOLDER ---\nYour own folder for this run: ${scratch.replace(/\\/g, "/")}\nRelative paths and bash start here. It is for working files (notes, probes, scripts) and is cleared a week after the run. A file the task asks you to produce (a report, an export) goes where the task says, or in the workspace: ${keep}\nDo NOT edit Local Agent X's source code.\n--- END WORK FOLDER ---\n`,
  };
}

/** Where a worker carrying on from an earlier one starts: that worker's kept
 *  branch, which must be a worker branch of this repository. A name that is
 *  not one is refused, so the spawner hears why instead of a fresh start. */
async function carryOnFrom(repoDir: string, branch: string | undefined): Promise<{ startFrom?: string }> {
  if (!branch?.trim()) return {};
  const name = branch.trim().replace(/^refs\/heads\//, "");
  if (!/^agent\/[\w.-]+$/.test(name)) throw new AgentWorkspaceError(`continue_branch must be a worker's branch (agent/<id>), not ${branch}`);
  try { await gitAsync(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], repoDir); }
  catch { throw new AgentWorkspaceError(`there is no branch ${name} in ${repoDir} to carry on from`); }
  return { startFrom: `refs/heads/${name}` };
}

function carryOnNote(carry: { startFrom?: string }): string {
  if (!carry.startFrom) return "";
  const from = carry.startFrom.replace(/^refs\/heads\//, "");
  return `This branch carries on from ${from}, an earlier worker's: its commits are already here (git log shows them). Pick up where it stopped; do not redo what it finished.\n`;
}

/** Undo provisionAgentWorkspace's registrations. Idempotent. A folder made for
 *  the run and left empty is removed (run-folders.ts): its scratch, and a
 *  `work_dir` name that did not exist before it. */
export function releaseAgentWorkspace(ws: AgentWorkspace, security: SecurityLayer, runSessionId: string): void {
  // The other agents in the project learn what this run changed (finished-note.ts).
  noteRunFinished(runSessionId);
  if (ws.worktree) {
    security.removeAllowedPath(ws.worktree.path, runSessionId);
    security.releaseFence(runSessionId);
  }
  if (ws.workRoot) {
    security.removeAllowedPath(ws.workRoot, runSessionId);
    if (ws.writeFenced) security.releaseFence(runSessionId);
    clearSessionWorkRoot(runSessionId);
  }
  if (ws.scratch) dropEmptyScratch(ws.scratch);
  releaseRunFolders(runSessionId);
}
