/**
 * A native Android app made ready for the judge: the APK built from the
 * project (its `build` line, run in the cage like a web app's start line),
 * installed on an emulator, and opened fresh before each scenario.
 * app-launcher.ts is the web counterpart; android-driver.ts drives the screen.
 *
 * Only an emulator is used. Each scenario starts with the app's data cleared,
 * as each web scenario starts in a fresh browser context, and clearing an app
 * on the owner's own phone would wipe what they keep in it.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { adbShell, installApk, launchInstalledApp, listAvds, listDevices, startEmulator } from "../../android/index.js";
import { getSandboxStatus } from "../../sandbox/index.js";
import { evaluateShellCommand } from "../../security/layer/index.js";
import { onOtherComputerThan } from "../../security/layer/local-path.js";
import { notOnThisComputer } from "../../security/layer/other-computer.js";
import { runCaged } from "../../tools/caged-spawn.js";
import { LaunchRefused } from "./app-launcher.js";
import type { AndroidLaunchSpec, DeviceBaseline, ProjectLaunchSpec } from "./types.js";
import { readBaseline, restoreDevice } from "./android-device-state.js";

/** The app on the emulator the judge installed it on, with how that emulator was set before the judge. */
export type AppOnEmulator = AndroidLaunchSpec & { serial: string; baseline: DeviceBaseline };

/** The emulator LAX's own Android setup creates (src/android/sdk-installer.ts). */
const DEFAULT_AVD = "lax_default";
const BOOT_TIMEOUT_MS = 3 * 60_000;

export interface AndroidTarget {
  /** The spec with the device the app was installed on. */
  spec: AppOnEmulator;
  /** Closes the app and lets the next judging have the emulator. */
  stop: () => Promise<void>;
}

/** One judging drives the emulator at a time: two parallel chunk judgings
 *  tapping one screen would each score the other's taps. */
let deviceQueue: Promise<void> = Promise.resolve();

function takeDeviceTurn(): Promise<() => void> {
  let release!: () => void;
  const done = new Promise<void>((r) => { release = r; });
  const turn = deviceQueue.then(() => release);
  deviceQueue = deviceQueue.then(() => done);
  return turn;
}

export interface AndroidTargetDeps {
  build: (projectDir: string, command: string, timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  device: (spec: AndroidLaunchSpec) => Promise<string>;
  install: (serial: string, apkPath: string) => Promise<string>;
  shell: (serial: string, args: string[]) => Promise<string>;
}

const realDeps: AndroidTargetDeps = { build: buildApk, device: emulatorFor, install: installApk, shell: (serial, args) => adbShell(serial, args) };

export async function prepareAndroidTarget(
  projectDir: string, launch: ProjectLaunchSpec, signal?: AbortSignal, deps: AndroidTargetDeps = realDeps,
): Promise<AndroidTarget> {
  const spec = launch.android;
  if (!spec) throw new Error("not an Android launch spec");
  if (spec.build) await deps.build(projectDir, spec.build, launch.readyTimeoutMs, signal);
  const apk = isAbsolute(spec.apk) ? spec.apk : join(projectDir, spec.apk);
  if (onOtherComputerThan([projectDir], apk)) throw new Error(notOnThisComputer(spec.apk));
  if (!existsSync(apk)) throw new Error(`there is no APK at ${spec.apk}${spec.build ? ` after \`${spec.build}\` ran` : ""}`);
  const release = await takeDeviceTurn();
  try {
    signal?.throwIfAborted();
    const serial = await deps.device(spec);
    const said = await deps.install(serial, apk);
    if (!/^Success\s*$/m.test(said)) throw new Error(`the APK did not install on ${serial}: ${said.trim().slice(0, 300)}`);
    const shell = (args: string[]) => deps.shell(serial, args);
    const baseline = await readBaseline(shell);
    const stop = async () => {
      // Already closed, or the emulator is gone: nothing left to put back.
      await shell(["am", "force-stop", spec.package]).catch(() => "");
      await restoreDevice(shell, baseline).catch(() => undefined);
      release();
    };
    return { spec: { ...spec, serial, baseline }, stop };
  } catch (e) {
    release();
    throw e;
  }
}

/** An emulator that is up, or one booted for the judge. */
async function emulatorFor(spec: AndroidLaunchSpec): Promise<string> {
  const online = (await listDevices().catch(() => [])).filter((d) => d.state === "device" && d.serial.startsWith("emulator-"));
  if (online.length > 0) return online[0].serial;
  const avds = await listAvds().catch(() => [] as string[]);
  const avd = [spec.avd, DEFAULT_AVD].find((a) => a && avds.includes(a)) ?? avds[0];
  if (!avd) {
    throw new LaunchRefused("this machine has no Android emulator to judge the app on (no AVD is set up). The judge never uses a physical phone: it clears the app's data before each scenario.");
  }
  return (await startEmulator(avd, BOOT_TIMEOUT_MS)).serial;
}

/** Runs the project's APK build to completion, as the shell tool would run it. */
async function buildApk(projectDir: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const verdict = evaluateShellCommand(command, undefined, undefined, undefined, undefined, getSandboxStatus().confined);
  if (!verdict.allowed) throw new LaunchRefused(`blocked by shell policy: ${verdict.reason}`);
  const run = await runCaged(command, { cwd: projectDir, env: {}, detached: process.platform !== "win32", signal, timeoutMs })
    .catch((e: Error) => { throw new LaunchRefused(`the APK build could not be run on this machine: ${e.message}`); });
  if (run.kind === "abort") throw new Error("app launch aborted");
  const tail = (run.stderr.trim() || run.stdout.trim()).slice(-600);
  if (run.kind === "timeout") throw new Error(`the APK build (\`${command}\`) did not finish within ${Math.round(timeoutMs / 1000)}s: ${tail}`);
  if (run.code !== 0) throw new Error(`the APK build (\`${command}\`) failed (exit ${run.code}): ${tail}`);
}

/** The app opened as if just installed, on the emulator as it was before the
 *  judge (real clock, starting zone and screen): its data cleared, its crash
 *  log emptied, its first screen in front. */
export async function openFreshApp(spec: AppOnEmulator): Promise<void> {
  const { serial } = spec;
  await restoreDevice((args) => adbShell(serial, args), spec.baseline);
  await adbShell(serial, ["pm", "clear", spec.package]);
  await adbShell(serial, ["logcat", "-b", "crash", "-c"]).catch(() => ""); // an empty crash buffer cannot be cleared on some images
  await startApp(spec);
}

/** The app's first screen brought up from closed, its data as it is. */
export async function startApp(spec: AppOnEmulator): Promise<void> {
  const { serial } = spec;
  if (!spec.activity) return launchInstalledApp(serial, spec.package);
  // ".MainActivity" and "MainActivity" are the package's own; a dotted name is taken as written.
  const activity = `${spec.package}/${spec.activity.includes(".") ? spec.activity : `.${spec.activity}`}`;
  const said = await adbShell(serial, ["am", "start", "-W", "-S", "-n", activity], 60_000);
  if (/^Error/m.test(said)) throw new Error(`could not open ${activity}: ${said.trim().slice(0, 300)}`);
}
