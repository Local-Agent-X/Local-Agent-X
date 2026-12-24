// The desktop app comes back when it died without quitting (2026-12-08: it was
// ended from outside, and nothing restarted it for a day).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fake = vi.hoisted(() => ({ exit: vi.fn() }));
vi.mock("electron", () => ({
  app: { exit: fake.exit, getVersion: () => "0.5.13", getPath: () => "", on: vi.fn(), isPackaged: true },
  crashReporter: { start: vi.fn() },
}));

import { RECOVER_FLAG, exitIfNothingToRecover, lastRunDied, recoveryTaskXml } from "./crash-recovery";
import type { RunMarker } from "./crash-report";

const marker = (state: RunMarker["state"], pid: number): RunMarker => ({ pid, startedAt: "2026-12-08T22:00:00.000Z", version: "0.5.13", state });

describe("whether a recovery launch starts the app", () => {
  it("only when the last run never quit and its process is gone", () => {
    const alive = (pid: number) => pid === 1;
    expect(lastRunDied(marker("running", 2), alive)).toBe(true);
    expect(lastRunDied(marker("running", 1), alive)).toBe(false);
    expect(lastRunDied(marker("clean", 2), alive)).toBe(false);
    expect(lastRunDied(null, alive)).toBe(false);
  });
});

describe("the launch itself", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-recover-")); fake.exit.mockClear(); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const write = (m: RunMarker) => writeFileSync(join(dir, "desktop-run.json"), JSON.stringify(m));

  it("is an ordinary start without the flag", () => {
    write(marker("clean", process.pid));
    expect(exitIfNothingToRecover(["LocalAgentX.exe"], dir)).toBe(false);
    expect(fake.exit).not.toHaveBeenCalled();
  });

  it("exits at once after the owner quit, and while the app is running", () => {
    write(marker("clean", 999_999));
    expect(exitIfNothingToRecover(["LocalAgentX.exe", RECOVER_FLAG], dir)).toBe(true);
    write(marker("running", process.pid));
    expect(exitIfNothingToRecover(["LocalAgentX.exe", RECOVER_FLAG], dir)).toBe(true);
    expect(fake.exit).toHaveBeenCalledTimes(2);
  });

  it("starts the app when the run that never quit is gone", () => {
    write(marker("running", 2_147_483_646));
    expect(exitIfNothingToRecover(["LocalAgentX.exe", RECOVER_FLAG], dir)).toBe(false);
    expect(fake.exit).not.toHaveBeenCalled();
  });

  it.each([
    { owner: "pid 0", pid: 0, starts: true },
    { owner: "a negative pid", pid: -1, starts: true },
    { owner: "a dead pid", pid: 2_147_483_646, starts: true },
    { owner: "this live process", pid: process.pid, starts: false },
  ])("a run marked running by $owner: starts the app = $starts", ({ pid, starts }) => {
    write(marker("running", pid));
    expect(exitIfNothingToRecover(["LocalAgentX.exe", RECOVER_FLAG], dir)).toBe(!starts);
    expect(fake.exit).toHaveBeenCalledTimes(starts ? 0 : 1);
  });
});

describe("the scheduled task", () => {
  const xml = recoveryTaskXml("C:\\Users\\a&b\\LocalAgentX.exe");

  it("never stops, pauses or slows the app it started", () => {
    // schtasks' own defaults: stop after 72 h, not on battery, below-normal priority.
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>");
    expect(xml).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(xml).toContain("<Priority>4</Priority>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
  });

  it("runs the app's own executable with the flag, every five minutes", () => {
    expect(xml).toContain("<Command>C:\\Users\\a&amp;b\\LocalAgentX.exe</Command>");
    expect(xml).toContain(`<Arguments>${RECOVER_FLAG}</Arguments>`);
    expect(xml).toContain("<Interval>PT5M</Interval>");
  });

  it("is removed by the uninstaller before it stops the app", () => {
    const script = readFileSync(join(__dirname, "../../scripts/uninstall/lax-uninstall.ps1"), "utf-8");
    const del = script.indexOf("schtasks /Delete /F /TN 'LocalAgentX Recover'");
    expect(del).toBeGreaterThan(-1);
    expect(del).toBeLessThan(script.indexOf("Get-Process -Name 'LocalAgentX'"));
  });
});
