import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  LAND_HINT, PREPARE_HINT, beginUpdateProgress, endUpdateProgress, promoteToInstalling, recordBuildDuration, updateProgress, updateStep, updateStepCount,
} from "./update-progress.js";
import { INTERRUPTED_NOTICE, clearInterruptedUpdate, recordInterruptedUpdate } from "./update-interrupted.js";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-progress-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  endUpdateProgress();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

describe("update progress", () => {
  it("is idle with nothing running, and full when an update is ready", () => {
    expect(updateProgress(false)).toMatchObject({ mode: "idle", percent: 0 });
    expect(updateProgress(true)).toMatchObject({ mode: "ready", percent: 100 });
  });

  it("moves through the steps in order and never goes backwards", () => {
    const t = 1_000_000;
    beginUpdateProgress("installing", t);
    updateStep("fetch", t);
    const p1 = updateProgress(false, t + 1_000).percent;
    updateStep("copy", t + 2_000);
    updateStep("build", t + 3_000);
    const p2 = updateProgress(false, t + 3_000).percent;
    expect(p2).toBeGreaterThan(p1);
    // A skipped dependency step hands its share over: the build starts past it.
    expect(p2).toBe(5 + 3 + 15);
    updateStep("copy", t + 4_000);
    expect(updateProgress(false, t + 4_000).percent).toBeGreaterThanOrEqual(p2);
  });

  it("advances inside the build by this machine's last build time, but never past 90 % of its share", () => {
    recordBuildDuration(10_000);
    const t = 2_000_000;
    beginUpdateProgress("installing", t);
    updateStep("build", t);
    expect(updateProgress(false, t + 5_000).percent).toBe(Math.round(23 + 55 * 0.5));
    expect(updateProgress(false, t + 60_000).percent).toBe(Math.round(23 + 55 * 0.9));
  });

  // A prepared install started the bar at 85 %: the preparation's share was
  // already done. Peter, 2026-11-15: start it at 0.
  it("runs a prepared install's bar from 0 over the install step alone", () => {
    const t = 3_000_000;
    beginUpdateProgress("installing", t, ["land"]);
    updateStep("land", t);
    expect(updateProgress(false, t).percent).toBe(0);
    expect(updateProgress(false, t + 1_500).percent).toBe(Math.round(95 * 0.5));
    expect(updateProgress(false, t + 60_000).percent).toBe(Math.round(95 * 0.9));
    // Steps outside the run don't move it.
    updateStep("build", t + 61_000);
    expect(updateProgress(false, t + 61_000).step).toBe("land");
  });

  it("reports an install once a click joins a background preparation", () => {
    beginUpdateProgress("preparing");
    expect(updateProgress(false).mode).toBe("preparing");
    promoteToInstalling();
    expect(updateProgress(false).mode).toBe("installing");
  });
});

describe("update progress — the install step follows file counts", () => {
  it("moves with backup and copy counts instead of parking at 94 % on a 3-second guess", () => {
    const t = 1_000_000;
    beginUpdateProgress("installing", t);
    updateStep("land", t);
    // Ten minutes in with no counts, the time estimate parks at 85 + 9.
    expect(updateProgress(false, t + 600_000).percent).toBe(94);
    endUpdateProgress();

    beginUpdateProgress("installing", t);
    updateStep("land", t);
    updateStepCount("Backing up the current version", 0, 1000, 0, 0.5, t);
    expect(updateProgress(false, t + 600_000).percent).toBe(85);
    updateStepCount("Backing up the current version", 500, 1000, 0, 0.5, t + 1);
    const half = updateProgress(false, t + 600_000);
    expect(half.percent).toBe(Math.round(85 + 10 * 0.25));
    expect(half.label).toBe("Backing up the current version — 500 of 1,000 files");
    updateStepCount("Installing the new files", 1000, 1000, 0.5, 1, t + 2);
    expect(updateProgress(false, t + 600_000).percent).toBe(Math.round(85 + 10 * 0.99));
  });

  it("says which step of how many, which run, and what closing the app would cost", () => {
    beginUpdateProgress("installing", 1);
    updateStep("deps", 1);
    const deps = updateProgress(false, 2);
    expect(deps).toMatchObject({ stepNumber: 3, stepCount: 6, hint: PREPARE_HINT });
    updateStep("land", 3);
    expect(updateProgress(false, 4)).toMatchObject({ stepNumber: 6, stepCount: 6, hint: LAND_HINT, runId: deps.runId });
    endUpdateProgress();
    beginUpdateProgress("installing", 5, ["land"]);
    expect(updateProgress(false, 6)).toMatchObject({ stepNumber: 1, stepCount: 1 });
    expect(updateProgress(false, 6).runId).not.toBe(deps.runId);
  });

  it("carries the retry notice while an interrupted update stands", () => {
    recordInterruptedUpdate(dir, { targetVersion: "b".repeat(40), previousVersion: "a".repeat(40), undoneAt: "now" });
    beginUpdateProgress("installing", 1);
    expect(updateProgress(false, 2).notice).toBe(INTERRUPTED_NOTICE);
    clearInterruptedUpdate(dir);
    expect(updateProgress(false, 3).notice).toBeUndefined();
  });
});
