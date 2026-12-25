/**
 * Undo a code worker's merge, and redo the undo (owner decision 2,
 * docs/proposals/harness-worker-kinds.md).
 *
 * Undo is a new commit on the base branch that puts the files the merge
 * changed back as they were before it: a revert, never a reset. Nothing is
 * deleted; the merge stays in history and the next step can bring it back.
 * Redo is the same kind of commit, putting the files back as the merge left
 * them. Both are refused, with the reason, when later work changed one of
 * the same files (an undo would take that work out with it), when the base
 * no longer holds the merge, or when a checkout of the base has uncommitted
 * edits to those files.
 *
 * The commit is built in a scratch index, so no checkout is switched; a
 * checkout of the base branch is moved by a fast-forward, which git refuses
 * rather than overwrite an edit.
 */
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { composeGitArgs, execGitSync, gitChildEnv, HARNESS_COMMIT_IDENTITY, isNoGitIdentity } from "../git-safety.js";
import { git } from "./worktree-core.js";
import { lastMergeCommit, mergeState, readMergeRecord, saveMergeRecord, type WorkerMergeRecord } from "./merge-ledger.js";

export interface MergeStepPreview {
  agentId: string;
  action: "undo" | "redo";
  /** One sentence naming what the step does, for the confirmation. */
  text: string;
  files: string[];
  /** Why the step cannot run now; absent when it can. */
  blocked?: string;
}

const MAX_NAMED_FILES = 5;

function gitWith(args: string[], cwd: string, env: NodeJS.ProcessEnv, input?: string): string {
  return execGitSync(composeGitArgs(args), {
    cwd, env, input, encoding: "utf-8", timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/** The folder that has `branch` checked out, if any does (the repo itself or one of its worktrees). */
function checkoutOf(repoRoot: string, branch: string): string | null {
  const blocks = git(["worktree", "list", "--porcelain"], repoRoot).split(/\n\s*\n/);
  for (const block of blocks) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (path && block.includes(`\nbranch refs/heads/${branch}`)) return path;
  }
  return null;
}

function named(files: string[]): string {
  const shown = files.slice(0, MAX_NAMED_FILES).join(", ");
  return files.length > MAX_NAMED_FILES ? `${shown} and ${files.length - MAX_NAMED_FILES} more` : shown;
}

function describe(record: WorkerMergeRecord, action: "undo" | "redo"): string {
  const n = `${record.files.length} file${record.files.length === 1 ? "" : "s"}`;
  const when = new Date(record.at).toLocaleString();
  return action === "undo"
    ? `Undo takes out "${record.label}": ${n} merged into ${record.baseBranch} at ${when} (${named(record.files)}). You can redo it.`
    : `Redo puts back "${record.label}": ${n} in ${record.baseBranch} (${named(record.files)}), as merged at ${when}.`;
}

function whyBlocked(record: WorkerMergeRecord, tip: string): string | undefined {
  const last = lastMergeCommit(record);
  try {
    git(["merge-base", "--is-ancestor", last, tip], record.repoRoot);
  } catch {
    return `${record.baseBranch} no longer holds this merge (its history was rewritten), so there is nothing here to ${mergeState(record) === "merged" ? "undo" : "redo"}.`;
  }
  const later = git(["log", "--format=%h %s", `${last}..${tip}`, "--", ...record.files], record.repoRoot);
  if (later) {
    const commits = later.split("\n");
    return `later work changed the same files, and would be taken out with it: ${commits.slice(0, 3).join("; ")}${commits.length > 3 ? ` and ${commits.length - 3} more` : ""}.`;
  }
  const checkout = checkoutOf(record.repoRoot, record.baseBranch);
  const dirty = checkout ? git(["diff", "--name-only", "HEAD", "--", ...record.files], checkout) : "";
  if (dirty) {
    return `${checkout} has uncommitted edits to: ${named(dirty.split("\n"))}. Commit or put them away first.`;
  }
  return undefined;
}

export function previewMergeStep(agentId: string): MergeStepPreview | null {
  const record = readMergeRecord(agentId);
  if (!record) return null;
  const action = mergeState(record) === "merged" ? "undo" : "redo";
  const tip = git(["rev-parse", `refs/heads/${record.baseBranch}`], record.repoRoot);
  const blocked = whyBlocked(record, tip);
  return { agentId, action, text: describe(record, action), files: record.files, ...(blocked ? { blocked } : {}) };
}

/** A commit on `tip` whose `files` are as they are in `state`, the rest untouched. */
function commitFilesAt(record: WorkerMergeRecord, tip: string, state: string, message: string): string {
  const index = join(tmpdir(), `lax-merge-undo-${randomBytes(6).toString("hex")}.index`);
  const env = { ...gitChildEnv(), GIT_INDEX_FILE: index };
  try {
    gitWith(["read-tree", tip], record.repoRoot, env);
    const present = new Map<string, string>();
    for (const entry of gitWith(["ls-tree", "-r", "-z", state, "--", ...record.files], record.repoRoot, env).split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab < 0) continue;
      const [mode, , sha] = entry.slice(0, tab).split(" ");
      present.set(entry.slice(tab + 1), `${mode} ${sha}`);
    }
    const zero = `0 ${"0".repeat(tip.length)}`;
    const info = record.files.map((f) => `${present.get(f) ?? zero}\t${f}\0`).join("");
    gitWith(["update-index", "-z", "--index-info"], record.repoRoot, env, info);
    const tree = gitWith(["write-tree"], record.repoRoot, env);
    const commitTree = ["commit-tree", tree, "-p", tip, "-m", message];
    try {
      return gitWith(commitTree, record.repoRoot, env);
    } catch (e) {
      if (!isNoGitIdentity((e as Error).message)) throw e;
      return gitWith([...HARNESS_COMMIT_IDENTITY, ...commitTree], record.repoRoot, env);
    }
  } finally {
    rmSync(index, { force: true });
  }
}

/**
 * Run the step the record is due (undo when merged, redo when undone).
 * `expected` is the step the owner confirmed: a record that moved on since
 * (another tab undid it first) is refused instead of doing the opposite.
 */
export function runMergeStep(agentId: string, expected: "undo" | "redo"): MergeStepPreview {
  const record = readMergeRecord(agentId);
  if (!record) throw new Error(`no merge recorded for ${agentId}`);
  const preview = previewMergeStep(agentId)!;
  if (preview.action !== expected) throw new Error(`this merge was already ${expected === "undo" ? "undone" : "redone"}`);
  if (preview.blocked) throw new Error(`Cannot ${expected}: ${preview.blocked}`);
  const tip = git(["rev-parse", `refs/heads/${record.baseBranch}`], record.repoRoot);
  const message = expected === "undo"
    ? `Revert "${record.label}"\n\nPuts back, as they were before ${record.after.slice(0, 10)}, the files merged from ${record.branch}. Redo brings them back.`
    : `Redo "${record.label}"\n\nPuts back the files merged from ${record.branch} in ${record.after.slice(0, 10)}, after an undo.`;
  const sha = commitFilesAt(record, tip, expected === "undo" ? record.before : record.after, message);
  const checkout = checkoutOf(record.repoRoot, record.baseBranch);
  if (checkout) git(["merge", "--ff-only", sha], checkout);
  else git(["update-ref", `refs/heads/${record.baseBranch}`, sha, tip], record.repoRoot);
  saveMergeRecord({ ...record, steps: [...record.steps, { action: expected, sha, at: new Date().toISOString() }] });
  return { ...preview, blocked: undefined };
}
