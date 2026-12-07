// A native Android app made ready for the judge: built, its APK found,
// installed, and the emulator handed to one judging at a time. The build,
// device and adb are stand-ins.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { prepareAndroidTarget, type AndroidTargetDeps } from "./android-target.js";
import type { ProjectLaunchSpec } from "./types.js";

function project(withApk = true): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-android-target-"));
  if (withApk) {
    mkdirSync(join(dir, "app"), { recursive: true });
    writeFileSync(join(dir, "app", "app-debug.apk"), "apk");
  }
  return dir;
}

const launch = (build?: string): ProjectLaunchSpec => ({
  start: "", readyUrl: "", readyTimeoutMs: 60_000,
  android: { apk: "app/app-debug.apk", package: "com.pmaj.habittracker", ...(build ? { build } : {}) },
});

function deps(over: Partial<AndroidTargetDeps> = {}) {
  const d = {
    build: vi.fn(async () => {}),
    device: vi.fn(async () => "emulator-5554"),
    install: vi.fn(async () => "Performing Streamed Install\nSuccess\n"),
    shell: vi.fn(async (_serial: string, args: string[]) => {
      if (args[0] === "getprop") return "America/Chicago\n";
      if (args.join(" ") === "wm size") return "Physical size: 1080x2400\nOverride size: 840x1867\n";
      return "";
    }),
    ...over,
  };
  return d;
}

const sentBy = (d: ReturnType<typeof deps>) => vi.mocked(d.shell).mock.calls.map((c) => c[1].join(" "));

describe("prepareAndroidTarget", () => {
  it("builds the APK, installs it on the emulator and scores against that device", async () => {
    const d = deps();
    const dir = project();
    const target = await prepareAndroidTarget(dir, launch("gradlew.bat assembleDebug"), undefined, d);
    expect(d.build).toHaveBeenCalledWith(dir, "gradlew.bat assembleDebug", 60_000, undefined);
    expect(d.install).toHaveBeenCalledWith("emulator-5554", join(dir, "app", "app-debug.apk"));
    expect(target.spec).toMatchObject({ serial: "emulator-5554", package: "com.pmaj.habittracker", baseline: { zone: "America/Chicago", screen: "840x1867" } });
    vi.mocked(d.shell).mockClear();
    await target.stop();
    // Closes the app and puts the emulator back as it found it: real time, its zone, its screen.
    expect(sentBy(d)).toEqual([
      "am force-stop com.pmaj.habittracker",
      expect.stringMatching(/^cmd alarm set-time \d+$/),
      "cmd time_detector set_auto_detection_enabled true",
      "cmd alarm set-timezone America/Chicago",
      "wm size 840x1867",
    ]);
  });

  it("says where the APK should have been when the build left none", async () => {
    const d = deps();
    await expect(prepareAndroidTarget(project(false), launch("gradlew.bat assembleDebug"), undefined, d))
      .rejects.toThrow("there is no APK at app/app-debug.apk after `gradlew.bat assembleDebug` ran");
    expect(d.device).not.toHaveBeenCalled();
  });

  it("fails with what adb said when the install does not succeed, and frees the emulator", async () => {
    const d = deps({ install: vi.fn(async () => "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]") });
    await expect(prepareAndroidTarget(project(), launch(), undefined, d)).rejects.toThrow(/INSTALL_FAILED_UPDATE_INCOMPATIBLE/);
    const next = await prepareAndroidTarget(project(), launch(), undefined, deps());
    await next.stop();
  });

  it("hands the emulator to one judging at a time", async () => {
    const first = await prepareAndroidTarget(project(), launch(), undefined, deps());
    let secondReady = false;
    const second = prepareAndroidTarget(project(), launch(), undefined, deps()).then((t) => { secondReady = true; return t; });
    await new Promise((r) => setTimeout(r, 20));
    expect(secondReady).toBe(false);
    await first.stop();
    await (await second).stop();
    expect(secondReady).toBe(true);
  });
});
