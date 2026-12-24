import { beforeEach, describe, expect, it, vi } from "vitest";

const runAdb = vi.hoisted(() => vi.fn());
vi.mock("./adb-run.js", () => ({ runAdb, runAdbText: vi.fn() }));

import { launchInstalledApp } from "./adb.js";

const adbSaid = (stdout: string, code = 0) => ({ code, stdout: Buffer.from(stdout), stderr: "" });

describe("launchInstalledApp", () => {
  beforeEach(() => { runAdb.mockReset(); });

  it("starts the app on the device by its package name alone", async () => {
    runAdb.mockResolvedValue(adbSaid("Events injected: 1\n"));
    await launchInstalledApp("emulator-5554", "com.example.app");
    expect(runAdb).toHaveBeenCalledExactlyOnceWith(
      ["-s", "emulator-5554", "shell", "monkey", "-p", "com.example.app", "-c", "android.intent.category.LAUNCHER", "1"],
    );
  });

  it.each([
    ["adb exits non-zero", adbSaid("", 252)],
    ["monkey finds no activity but exits zero", adbSaid("** No activities found to run, monkey aborted.\n")],
  ])("says the package has no launchable activity when %s", async (_when, result) => {
    runAdb.mockResolvedValue(result);
    await expect(launchInstalledApp("emulator-5554", "com.example.app"))
      .rejects.toThrow('"com.example.app" has no launchable activity on emulator-5554');
  });
});
