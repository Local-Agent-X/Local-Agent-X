// Start the desktop app again when it died without quitting.
//
// On 2026-12-08 the app was ended from outside (it had been started from
// another app's process tree, and that app's update took it down). Nothing
// brought it back: the server's own crash-restart lives inside the desktop
// process (server-process.ts), so it died with it, and the owner's phone had
// nothing to talk to for a day. Recovery has to live outside the app.
//
// Windows: a Task Scheduler task runs `LocalAgentX.exe --recover` every five
// minutes. That launch reads the run marker (crash-report.ts) before anything
// starts: a run that quit ("clean"), or one whose process is still alive, means
// there is nothing to recover, and the launch exits at once. Only a run marked
// "running" whose process is gone starts the app, which then writes its crash
// report as any start after a crash does. The owner quitting keeps it quit.
//
// macOS and Linux are not covered yet: a launchd agent or systemd timer is the
// same idea, and is not shipped until it can be run on those systems.

import { app } from "electron";
import { execFile } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { laxDataDir } from "./contract/data-dir.js";
import { readRunMarker, type RunMarker } from "./crash-report";

export const RECOVER_FLAG = "--recover";
export const RECOVER_TASK = "LocalAgentX Recover";

export function isRecoverLaunch(argv: readonly string[] = process.argv): boolean {
  return argv.includes(RECOVER_FLAG);
}

/** The last run never quit and its process is gone. Pure. A pid Windows has
 *  since given to another process reads as alive: that tick skips, safely. */
export function lastRunDied(marker: RunMarker | null, alive: (pid: number) => boolean): boolean {
  return marker?.state === "running" && !alive(marker.pid);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** First thing in main: a --recover launch with nothing to recover exits
 *  before the app starts anything. True when this launch is exiting. */
export function exitIfNothingToRecover(argv: readonly string[] = process.argv, dataDir: string = laxDataDir()): boolean {
  if (!isRecoverLaunch(argv)) return false;
  if (lastRunDied(readRunMarker(dataDir), pidAlive)) {
    console.log("[desktop] --recover: the last run ended without quitting; starting the app");
    return false;
  }
  app.exit(0);
  return true;
}

const xmlEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The task, as Task Scheduler XML. Not `schtasks /SC MINUTE`: a task made that
 * way stops what it started after 72 hours, will not start on battery, and runs
 * it at below-normal priority, and a recovered app IS what the task started.
 * So: no time limit, any power source, normal priority, the signed-in user's
 * own session (the app has windows), and no second copy while one runs.
 */
export function recoveryTaskXml(exePath: string): string {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts Local Agent X again if it stopped without being quit. Does nothing while it runs or after you quit it.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>false</StartWhenAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(exePath)}</Command>
      <Arguments>${RECOVER_FLAG}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** Register (or refresh) the recovery task. Windows, installed app only: a
 *  development Electron has no app to start. Never blocks startup. */
export function registerCrashRecovery(): void {
  if (process.platform !== "win32" || !app.isPackaged) return;
  let dir: string;
  try {
    dir = mkdtempSync(join(tmpdir(), "lax-recover-"));
    // schtasks reads the file in the encoding its declaration names.
    writeFileSync(join(dir, "task.xml"), Buffer.from(`﻿${recoveryTaskXml(process.execPath)}`, "utf16le"));
  } catch (e) {
    console.warn(`[desktop] crash recovery not set up: ${(e as Error).message}`);
    return;
  }
  execFile("schtasks", ["/Create", "/F", "/TN", RECOVER_TASK, "/XML", join(dir, "task.xml")], { windowsHide: true }, (err, _out, stderr) => {
    rmSync(dir, { recursive: true, force: true });
    if (err) console.warn(`[desktop] crash recovery not set up: ${String(stderr || err.message).trim()}`);
    else console.log(`[desktop] crash recovery task registered (${RECOVER_TASK})`);
  });
}
