/**
 * How far an update has got, for the progress bar (GET /api/updates/progress).
 *
 * Both routes report the step they are in; each step carries a fixed share of
 * the bar, set from the update timed on 2026-11-15 (the build is most of it).
 * Inside a step the bar advances with elapsed time against how long that step
 * usually takes, never past 90 % of its share until the step ends, so it moves
 * without claiming to be done. The build's usual time is this machine's own
 * last measured build, kept in the data dir. A step that is skipped (no
 * dependency change) hands its share over at once. The percent never goes
 * backwards within one run.
 *
 * A step that works through files (the install: backing up the current
 * version, then copying the new files) reports counts instead
 * (updateStepCount), and the bar follows them: a 27k-file install once sat at
 * "Installing… 94 %" for ten minutes against a 3-second guess. Each report
 * also says which step of how many it is, the run it belongs to (so the page
 * never draws one run's bar backwards), and, while an interruption would cost
 * something, what it would cost.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { getLaxDir } from "./lax-data-dir.js";
import { interruptedUpdateNotice } from "./update-interrupted.js";

export type UpdateStep = "fetch" | "copy" | "deps" | "build" | "test" | "land";
export type UpdateMode = "idle" | "preparing" | "installing" | "ready";

const STEPS: ReadonlyArray<{ step: UpdateStep; share: number; label: string; usualMs: number }> = [
  { step: "fetch", share: 5, label: "Downloading the new version…", usualMs: 4_000 },
  { step: "copy", share: 3, label: "Setting up a test copy…", usualMs: 3_000 },
  { step: "deps", share: 15, label: "Installing new dependencies…", usualMs: 90_000 },
  { step: "build", share: 55, label: "Building the new version…", usualMs: 50_000 },
  { step: "test", share: 7, label: "Starting the new version to test it…", usualMs: 8_000 },
  // A prepared install measured 2.6 s (2026-11-15).
  { step: "land", share: 10, label: "Installing…", usualMs: 3_000 },
];
const DONE_SHARE = 5;
const IN_STEP_CAP = 0.9;
/** A counted step can show nearly done, never done, until it ends. */
const COUNTED_CAP = 0.99;

/** While the install step runs, closing the app undoes the update. */
export const LAND_HINT = "Please don't close Local Agent X — this can take a few minutes. Closing now will undo the update and start over.";
/** Before it, closing only stops the preparation. */
export const PREPARE_HINT = "Closing Local Agent X now stops the update; it starts again next time.";

type Step = (typeof STEPS)[number];
/** Files done in the current step, and the slice of the step they fill. */
interface Count { label: string; done: number; total: number; from: number; to: number }
interface Run {
  id: number; mode: "preparing" | "installing"; steps: ReadonlyArray<Step>; index: number;
  stepStartedAt: number; percent: number; count: Count | null;
}
let run: Run | null = null;
let runs = 0;

export interface UpdateProgress {
  mode: UpdateMode; step: UpdateStep | null; label: string; percent: number;
  /** Which run this is: the page keeps one run's bar from going backwards. */
  runId?: number;
  /** "Step N of M". */
  stepNumber?: number; stepCount?: number;
  /** What closing the app now would cost. */
  hint?: string;
  /** The previous update was interrupted and undone; this one is the retry. */
  notice?: string;
}

function timingFile(): string { return join(getLaxDir(), "update-timing.json"); }

function usualMs(step: UpdateStep): number {
  if (step === "build") {
    try {
      const ms = (JSON.parse(readFileSync(timingFile(), "utf-8")) as { buildMs?: number }).buildMs;
      if (typeof ms === "number" && ms > 0) return ms;
    } catch { /* no build measured on this machine yet */ }
  }
  return STEPS.find((s) => s.step === step)!.usualMs;
}

/** Remembers how long this machine took to build an update, for the next bar. */
export function recordBuildDuration(ms: number): void {
  try { writeFileSync(timingFile(), JSON.stringify({ buildMs: Math.round(ms) })); } catch { /* the bar falls back to the default */ }
}

/** Share of the bar finished before step `index` of this run. */
const before = (r: Run, index: number): number => r.steps.slice(0, index).reduce((n, s) => n + s.share, 0);

function percentNow(r: Run, now: number): number {
  const s = r.steps[r.index];
  const c = r.count;
  const within = c && c.total > 0
    ? Math.min(COUNTED_CAP, c.from + (c.to - c.from) * Math.min(1, c.done / c.total))
    : Math.min(IN_STEP_CAP, (now - r.stepStartedAt) / usualMs(s.step));
  return before(r, r.index) + s.share * within;
}

/**
 * A run starts. `only` limits it to the steps it will actually take, which
 * then share the whole bar: landing an update prepared in the background is
 * only the install step, so its bar runs 0 → 100 % instead of starting at
 * the 85 % the preparation already covered.
 */
export function beginUpdateProgress(mode: "preparing" | "installing", now = Date.now(), only?: UpdateStep[]): void {
  const picked = only ? STEPS.filter((s) => only.includes(s.step)) : STEPS;
  const total = picked.reduce((n, s) => n + s.share, 0);
  const steps = picked.map((s) => ({ ...s, share: (s.share * (100 - DONE_SHARE)) / total }));
  run = { id: ++runs, mode, steps, index: 0, stepStartedAt: now, percent: 0, count: null };
}

/** The run moved on to `step`; steps it passed over (skipped) count as done. */
export function updateStep(step: UpdateStep, now = Date.now()): void {
  if (!run) return;
  const index = run.steps.findIndex((s) => s.step === step);
  if (index < run.index) return;
  run.percent = Math.max(run.percent, percentNow(run, now), before(run, index));
  run.index = index;
  run.stepStartedAt = now;
  run.count = null;
}

/** The current step is `done` of `total` files into the part of it that
 *  `label` names, which fills the step's share from `from` to `to` (0..1). */
export function updateStepCount(label: string, done: number, total: number, from = 0, to = 1, now = Date.now()): void {
  if (!run) return;
  run.percent = Math.max(run.percent, percentNow(run, now));
  run.count = { label, done, total, from, to };
}

/** Whether an update is running (preparing or installing). */
export function updateProgressActive(): boolean {
  return run !== null;
}

/** A click joined a background preparation: the bar now reports an install. */
export function promoteToInstalling(): void {
  if (run) run.mode = "installing";
}

let installs = 0;

/** Runs an install from its click to its end, network checks before the bar
 *  starts included: cut off in between, it is undone. */
export async function whileInstalling<T>(install: () => Promise<T>): Promise<T> {
  installs++;
  try { return await install(); } finally { installs--; }
}

/** Whether an install is under way, whoever started it: no restart may happen now.
 *  The installs themselves say so, never the bar, which only draws one. */
export function isInstallingUpdate(): boolean {
  return installs > 0;
}

/** The run ended (prepared, installed, or failed): the bar goes away or shows ready. */
export function endUpdateProgress(): void {
  run = null;
}

export function updateProgress(isReady: boolean, now = Date.now()): UpdateProgress {
  if (!run) return { mode: isReady ? "ready" : "idle", step: null, label: isReady ? "Update ready to install" : "", percent: isReady ? 100 : 0 };
  run.percent = Math.min(100 - DONE_SHARE, Math.max(run.percent, percentNow(run, now)));
  const s = run.steps[run.index];
  const c = run.count;
  const label = c ? `${c.label}${c.total > 0 ? ` — ${c.done.toLocaleString("en-US")} of ${c.total.toLocaleString("en-US")} files` : ""}` : s.label;
  const notice = interruptedUpdateNotice();
  return {
    mode: run.mode, step: s.step, label, percent: Math.round(run.percent), runId: run.id,
    stepNumber: run.index + 1, stepCount: run.steps.length,
    hint: s.step === "land" ? LAND_HINT : PREPARE_HINT,
    ...(notice ? { notice } : {}),
  };
}
