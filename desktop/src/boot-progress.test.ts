// The splash during a long boot step: it shows the step moving, and offers
// Repair only once the step has stopped, never on a clock while it moves.
// A 5-minute timer once offered Repair over a restore that was 19,000 files
// in, and Repair started it over.
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./window", () => ({ isOnSplash: () => false }));
vi.mock("./splash-recovery", () => ({
  hideSplashRecovery: vi.fn(), setSplashHint: vi.fn(), setSplashProgress: vi.fn(), setSplashStatus: vi.fn(), showSplashRecovery: vi.fn(),
}));

import { BOOT_STATUS_FILE, type BootStatus } from "./contract/boot-status.js";
import { BootProgressTracker, STALL_MS, UNCOUNTED_STALL_MS, bootProgress, readBootStatus } from "./boot-progress";
import { describeBootStatus, describeStall, timeLeft } from "./boot-progress-text";
import { SPLASH_RECOVERY_GRACE_MS, decideSplash } from "./boot-progress-watch";

const MIN = 60_000;
function status(done: number, over: Partial<BootStatus> = {}): BootStatus {
  return { version: 1, task: "update-rollback", phase: "restoring", done, total: 27_293, pid: process.pid, startedAt: 0, updatedAt: 0, ...over };
}

afterEach(() => bootProgress.observe(null, 0));

describe("the boot progress tracker", () => {
  it("is advancing while the count moves, and stalled once it stops for STALL_MS", () => {
    const t = new BootProgressTracker(() => true);
    t.observe(status(100), 0);
    t.observe(status(200), 10_000);
    expect(t.advancing(10_000 + STALL_MS - 1)).toBe(true);
    t.observe(status(200), 10_000 + STALL_MS);
    expect(t.advancing(10_000 + STALL_MS)).toBe(false);
    expect(t.stalled(10_000 + STALL_MS)).toBe(true);
  });

  it("is never advancing once its writer has exited", () => {
    const t = new BootProgressTracker(() => false);
    t.observe(status(100), 0);
    expect(t.advancing(1)).toBe(false);
  });

  it("gives a step with no count longer before calling it stalled", () => {
    const t = new BootProgressTracker(() => true);
    t.observe(status(0, { task: "update-finish", phase: "finishing", total: 0 }), 0);
    expect(t.advancing(STALL_MS + 1)).toBe(true);
    expect(t.advancing(UNCOUNTED_STALL_MS + 1)).toBe(false);
  });

  it("estimates the time left from the recent rate", () => {
    const t = new BootProgressTracker(() => true);
    t.observe(status(1_000, { total: 3_000 }), 0);
    t.observe(status(2_000, { total: 3_000 }), 10_000);
    expect(t.remainingMs()).toBe(10_000);
  });

  it("ignores a status file a previous launch left behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-boot-status-"));
    try {
      writeFileSync(join(dir, BOOT_STATUS_FILE), JSON.stringify(status(5, { updatedAt: 1_000 })));
      expect(readBootStatus(2_000, dir)).toBeNull();
      expect(readBootStatus(500, dir)).toMatchObject({ done: 5 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the splash", () => {
  it("never offers Repair while the restore advances, however long it has run", () => {
    const launch = 0;
    let done = 0;
    for (let now = 0; now <= 40 * MIN; now += MIN) {
      bootProgress.observe(status((done += 700)), now);
      const action = decideSplash(now, launch);
      expect(action.kind).toBe("progress");
    }
  });

  it("offers Repair, saying the undo resumes, once the count stops for STALL_MS", () => {
    bootProgress.observe(status(19_000), 0);
    bootProgress.observe(status(19_000), STALL_MS + 1);
    const action = decideSplash(STALL_MS + 1, 0);
    expect(action).toMatchObject({ kind: "stalled" });
    expect(action.kind === "stalled" && action.hint).toMatch(/does not start over/);
  });

  it("keeps the old quiet-boot rule when nothing reports", () => {
    expect(decideSplash(SPLASH_RECOVERY_GRACE_MS, 0).kind).toBe("wait");
    expect(decideSplash(SPLASH_RECOVERY_GRACE_MS + 1, 0).kind).toBe("slow");
  });

  it("says what is happening, how far, and not to close the app", () => {
    const text = describeBootStatus(status(12_400), 3 * MIN);
    expect(text.status).toBe("Undoing an update that didn't finish — restoring 12,400 of 27,293 files");
    expect(text.hint).toBe("about 3 minutes left. Please don't close Local Agent X.");
    expect(text.fraction).toBeCloseTo(12_400 / 27_293);
    expect(describeStall(status(12_400)).status).toBe("Undoing the update has stopped at 12,400 of 27,293 files");
    expect(timeLeft(20_000)).toBe("less than a minute left");
    expect(timeLeft(null)).toBe("");
  });
});
