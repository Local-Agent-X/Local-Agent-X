/**
 * The record of every merge a code worker's branch made, kept so the owner
 * can undo it later and redo the undo (merge-undo.ts). One file per merge
 * under <lax dir>/agency/merges/, named by the worker's id: the commit the
 * base was on before, the commit it moved to, the files that changed, and
 * every undo and redo since, newest last.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { git } from "./worktree-core.js";
import type { MergeLanding } from "./worktree-lifecycle.js";

export interface MergeStep {
  action: "undo" | "redo";
  /** The commit the step made on the base branch. */
  sha: string;
  at: string;
}

export interface WorkerMergeRecord {
  agentId: string;
  repoRoot: string;
  baseBranch: string;
  /** The worker's branch, kept in history even after its folder is gone. */
  branch: string;
  /** What the worker was asked to do, in the words that name it to the owner. */
  label: string;
  before: string;
  after: string;
  files: string[];
  at: string;
  steps: MergeStep[];
}

function mergesDir(): string {
  return join(getLaxDir(), "agency", "merges");
}

function fileOf(agentId: string): string {
  if (!/^[\w.-]+$/.test(agentId)) throw new Error(`not a worker id: ${agentId}`);
  return join(mergesDir(), `${agentId}.json`);
}

export function saveMergeRecord(record: WorkerMergeRecord): void {
  mkdirSync(mergesDir(), { recursive: true });
  const path = fileOf(record.agentId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  renameSync(tmp, path);
}

export function readMergeRecord(agentId: string): WorkerMergeRecord | null {
  const path = fileOf(agentId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as WorkerMergeRecord;
  } catch {
    return null; // a torn or hand-edited file: treated as no record, never guessed at
  }
}

/** Keep a worker's merge, with the files it changed, so it can be undone. */
export function recordWorkerMerge(agentId: string, landed: MergeLanding, label: string): WorkerMergeRecord {
  const files = git(["diff", "--name-only", "-z", landed.before, landed.after], landed.repoRoot).split("\0").filter(Boolean);
  const record: WorkerMergeRecord = { agentId, ...landed, label: label.trim().slice(0, 120) || agentId, files, at: new Date().toISOString(), steps: [] };
  saveMergeRecord(record);
  return record;
}

/** The merges recorded, newest first. */
export function listMergeRecords(limit = 50): WorkerMergeRecord[] {
  if (!existsSync(mergesDir())) return [];
  return readdirSync(mergesDir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => readMergeRecord(f.slice(0, -".json".length)))
    .filter((r): r is WorkerMergeRecord => r !== null)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, limit);
}

/** "merged" until undone; an undo then a redo is merged again. */
export function mergeState(record: WorkerMergeRecord): "merged" | "undone" {
  return record.steps.at(-1)?.action === "undo" ? "undone" : "merged";
}

/** The newest commit this merge put on the base: the merge, or its last undo or redo. */
export function lastMergeCommit(record: WorkerMergeRecord): string {
  return record.steps.at(-1)?.sha ?? record.after;
}
