/**
 * Orchestrator state — persists the live state of an in-flight build run
 * so it can resume after a LAX server restart.
 *
 * Why this exists: `run_build_plan` runs for hours. LAX gets
 * restarted unexpectedly (AV quarantine, OOM, port conflict, user
 * triggers a reboot). Without persistence, every restart loses 4 hours
 * of progress. The state file IS the contract for resumability.
 *
 * Location: `<project_dir>/.lax-build-run.json`. Per-project
 * so different concurrent builds keep independent state. The initial
 * write is load-bearing; the manager refuses to start without it.
 *
 * Distinct from `.lax-build-history.json` (failure-recovery halt
 * history). That file accumulates across runs; this one is per-run.
 *
 * On every chunk boundary the orchestrator manager rewrites this file
 * atomically. On LAX boot, a scanner reads it and decides whether to
 * resume.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { InTreeChunk } from "../loop/types.js";
import type { FinishProgress } from "../finish-gates/fix-chunk.js";

export const ORCHESTRATOR_STATE_FILENAME = ".lax-build-run.json";
/** Pre-rename filename — read (and cleared) for runs started before the rename. */
const LEGACY_STATE_FILENAME = ".primal-orchestrator-state.json";
const STATE_FILE_VERSION = 1;

export type OrchestratorPhase =
  | "starting"      // orchestrator just registered, no chunk has run yet
  | "running"       // mid-chunk or between chunks
  | "paused"        // the owner paused it: its work is kept, it goes on when resumed (run-control.ts)
  | "halted"        // halted with a reason (user must intervene)
  | "complete"      // all chunks shipped + final phase gate passed
  | "abandoned";    // server restarted and we couldn't resume cleanly

export interface OrchestratorState {
  /** Schema version — bump when fields change. */
  version: number;
  /** Identifier for this orchestrator run. Maps to the chat opId. */
  opId: string;
  /** Chat session that owns this run — for routing completion narration. */
  sessionId: string;
  /** Absolute path to project_dir. */
  projectDir: string;
  /** Absolute path to spec/plan.md. */
  planPath: string;
  /** Total chunk count in plan. */
  totalChunks: number;
  /** 1-indexed chunk the orchestrator is currently working on (or last completed if phase==halted/complete). */
  currentChunk: number;
  /** Chunk number to resume at after a restart. = lastCommitted + 1 for proceed flows. */
  resumeAtChunk: number;
  /** Number of chunks committed so far. */
  chunksCommitted: number;
  /** Current orchestrator phase. */
  phase: OrchestratorPhase;
  /** Halt reason when phase==halted. Empty otherwise. */
  haltReason: string;
  /** Gate that fired the halt — null when not halted. */
  haltGate: string | null;
  /** ISO timestamps. */
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** Optional starting chunk override (when resuming or running a partial range). */
  startingChunkOverride: number | null;
  /** Optional cap on chunks for this invocation. */
  maxChunks: number | null;
  /**
   * Every chunk in this run's scope that is on the base branch, in any order.
   * `chunksCommitted` counts only the unbroken run of them from the scope's
   * start, which is where a resume begins; a build that sets a chunk aside
   * lands the ones after it, and without this list a resume would build those
   * again. Absent in a state file written before the list existed.
   */
  landedChunks?: number[];
  /** The chunk part-built in the project tree when the run stopped, until a
   *  pause or the next start moves its work onto a branch (run-control.ts). */
  inTreeChunk?: InTreeChunk;
  /** Where the finish checks have got to, so a resume goes on from there. */
  finish?: FinishProgress;
  /** The commit the build started from: its finish checks attack what changed
   *  since (finish-gates/breakers.ts). Absent before the project had a commit,
   *  and in a state file written before it existed: the whole app is attacked. */
  startSha?: string;
}

export function buildRunStatePath(projectDir: string): string {
  return join(projectDir, ORCHESTRATOR_STATE_FILENAME);
}

export function exists(projectDir: string): boolean {
  return existsSync(buildRunStatePath(projectDir)) || existsSync(join(projectDir, LEGACY_STATE_FILENAME));
}

/**
 * Read the orchestrator state file. Returns null if missing OR malformed
 * (rather than throwing) — callers treat "no state" as "no in-flight run."
 * Version-mismatch returns null too; we don't try to migrate.
 */
export function read(projectDir: string): OrchestratorState | null {
  let p = buildRunStatePath(projectDir);
  if (!existsSync(p)) p = join(projectDir, LEGACY_STATE_FILENAME);
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf-8")) as Partial<OrchestratorState>;
    if (raw.version !== STATE_FILE_VERSION) return null;
    if (!raw.opId || !raw.projectDir || !raw.phase) return null;
    return raw as OrchestratorState;
  } catch {
    return null;
  }
}

/**
 * Atomic write: write to a `.tmp` sibling, then rename. Prevents a partial
 * file from being read mid-write if the process dies. On any IO error we
 * clean up the temp file, log, and return false for the caller to handle.
 */
export function write(state: OrchestratorState): boolean {
  const final = buildRunStatePath(state.projectDir);
  const tmp = final + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, final);
    return true;
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    process.stderr.write(`[orchestrator-state] write failed: ${(e as Error).message}\n`);
    return false;
  }
}

/**
 * Delete the state file. Called on clean completion AND on user-explicit
 * abandon. Resume logic relies on the file's presence to detect in-flight
 * runs; leaving a complete file would cause spurious resume attempts.
 */
export function clear(projectDir: string): boolean {
  let cleared = true;
  for (const p of [buildRunStatePath(projectDir), join(projectDir, LEGACY_STATE_FILENAME)]) {
    try {
      if (existsSync(p)) unlinkSync(p);
    } catch (error) {
      cleared = false;
      process.stderr.write(`[orchestrator-state] clear failed: ${(error as Error).message}\n`);
    }
  }
  return cleared;
}

/** A run's ordered scope: the plan's chunks from `startingChunk`, `maxChunks` of them or to the plan's end. */
export function runScopeOf(planChunks: readonly number[], startingChunk: number, maxChunks?: number | null): number[] {
  const start = planChunks.indexOf(startingChunk);
  if (start < 0) return [];
  return planChunks.slice(start, maxChunks ? Math.min(start + maxChunks, planChunks.length) : planChunks.length);
}

export function makeInitial(opts: {
  opId: string;
  sessionId: string;
  projectDir: string;
  planPath: string;
  totalChunks: number;
  startingChunk: number;
  maxChunks?: number;
  /** Chunks in scope an earlier run of this build already landed. */
  landedChunks?: number[];
  /** The finish checks' place in an earlier run of this build. */
  finish?: FinishProgress;
  /** The plan's chunk numbers in order. With them, the chunks of this run's
   *  scope that already landed count as committed from the start: a run
   *  resumed with every chunk landed lands none, so its count stayed 0 and a
   *  second restart no longer read the build as past its plan, and judged its
   *  finish checks again. */
  planChunks?: readonly number[];
  /** The commit the build started from. */
  startSha?: string;
}): OrchestratorState {
  const now = new Date().toISOString();
  const landed = new Set(opts.landedChunks ?? []);
  const scope = opts.planChunks ? runScopeOf(opts.planChunks, opts.startingChunk, opts.maxChunks) : [];
  let committed = 0;
  while (committed < scope.length && landed.has(scope[committed])) committed++;
  const last = committed > 0 ? scope[committed - 1] : null;
  return {
    version: STATE_FILE_VERSION,
    opId: opts.opId,
    sessionId: opts.sessionId,
    projectDir: opts.projectDir,
    planPath: opts.planPath,
    totalChunks: opts.totalChunks,
    currentChunk: last ?? opts.startingChunk,
    resumeAtChunk: last != null ? last + 1 : opts.startingChunk,
    chunksCommitted: committed,
    phase: "starting",
    haltReason: "",
    haltGate: null,
    startedAt: now,
    updatedAt: now,
    completedAt: null,
    startingChunkOverride: opts.startingChunk,
    maxChunks: opts.maxChunks ?? null,
    landedChunks: [...new Set(opts.landedChunks ?? [])].sort((a, b) => a - b),
    ...(opts.finish ? { finish: opts.finish } : {}),
    ...(opts.startSha ? { startSha: opts.startSha } : {}),
  };
}

/** Record that `chunkNumber` is on the base branch, whatever landed before it. */
export function noteChunkLanded(state: OrchestratorState, chunkNumber: number): OrchestratorState {
  const landed = new Set(state.landedChunks ?? []);
  if (landed.has(chunkNumber)) return state;
  landed.add(chunkNumber);
  return { ...state, landedChunks: [...landed].sort((a, b) => a - b), updatedAt: new Date().toISOString() };
}

export function markChunkStarted(state: OrchestratorState, chunkNumber: number): OrchestratorState {
  return {
    ...state,
    phase: "running",
    currentChunk: chunkNumber,
    updatedAt: new Date().toISOString(),
  };
}

export function markChunkLanded(state: OrchestratorState, chunkNumber: number): OrchestratorState {
  return {
    ...state,
    phase: "running",
    currentChunk: chunkNumber,
    resumeAtChunk: chunkNumber + 1,
    chunksCommitted: state.chunksCommitted + 1,
    updatedAt: new Date().toISOString(),
  };
}

export function markHalted(state: OrchestratorState, chunkNumber: number, gate: string, reason: string): OrchestratorState {
  return {
    ...state,
    phase: "halted",
    currentChunk: chunkNumber,
    haltGate: gate,
    // Cap the persisted reason: this string is rewritten to disk on every
    // event and broadcast to the chat session. A raw git stderr dump once
    // made it 3.6MB (CRLF warning spam) — the reason must stay a message.
    haltReason: reason.length > 4000 ? reason.slice(0, 4000) + " …[truncated]" : reason,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * A chunk landed or was set aside: it is no longer part-built in the tree, and
 * a finish fix among the round's is done. Applied on the loop's own event, not
 * only on its later callback: killed between the two, the state still named
 * the landed chunk as in progress, and the next start "kept" it by moving its
 * commit off the project (stopped-run.ts).
 */
export function settleChunk(state: OrchestratorState, chunkNumber: number): OrchestratorState {
  const inTree = state.inTreeChunk?.chunk === chunkNumber;
  const fix = state.finish?.fixes.some((c) => c.number === chunkNumber) && !state.finish.done.includes(chunkNumber);
  if (!inTree && !fix) return state;
  const { inTreeChunk, ...rest } = state;
  return {
    ...rest,
    ...(inTreeChunk && !inTree ? { inTreeChunk } : {}),
    ...(fix && state.finish ? { finish: { ...state.finish, done: [...state.finish.done, chunkNumber] } } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The state after one of the loop's events: the whole of what a run records
 * as it goes, so the state file is a function of the events and the progress
 * callbacks, and a test can drive it exactly as the manager does
 * (test/auto-build-kill-resume.test.ts). `scopeChunks` is the run's ordered
 * scope: the committed count advances only across its landed prefix. A
 * finish-gate fix chunk is not one of the plan's, so it is not counted there.
 */
export function applyLoopEvent(
  state: OrchestratorState,
  event: { type: string; chunkNumber: number; message: string },
  scopeChunks: readonly number[],
): OrchestratorState {
  let next = state;
  if (event.type === "chunk-landed" || event.type === "chunk-set-aside") next = settleChunk(next, event.chunkNumber);
  if (event.type === "chunk-start") return markChunkStarted(next, event.chunkNumber);
  if (event.type === "halt") return markHalted(next, event.chunkNumber, "loop", event.message);
  if (event.type !== "chunk-landed" || !scopeChunks.includes(event.chunkNumber)) return next;
  next = noteChunkLanded(next, event.chunkNumber);
  const landed = new Set(next.landedChunks);
  for (let i = next.chunksCommitted; i < scopeChunks.length && landed.has(scopeChunks[i]); i++) {
    next = markChunkLanded(next, scopeChunks[i]);
  }
  return next;
}

/** Paused by the owner: nothing halted it, and it waits for Resume. */
export function markPaused(state: OrchestratorState): OrchestratorState {
  return { ...state, phase: "paused", haltReason: "", haltGate: null, updatedAt: new Date().toISOString() };
}

export function markComplete(state: OrchestratorState): OrchestratorState {
  const now = new Date().toISOString();
  return {
    ...state,
    phase: "complete",
    updatedAt: now,
    completedAt: now,
  };
}

export function markAbandoned(state: OrchestratorState, reason: string): OrchestratorState {
  return {
    ...state,
    phase: "abandoned",
    haltReason: reason,
    haltGate: "abandoned-on-restart",
    updatedAt: new Date().toISOString(),
  };
}
