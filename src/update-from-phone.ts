/**
 * Updating this app from the paired phone: what the Desktop page of its settings
 * reads and the three buttons on it (routes/settings/updates-phone.ts).
 *
 * It is the desktop's own update, pressed from elsewhere. The install is
 * applyUpdateNow (update-service.ts), with its checks and its lock; the restart
 * waits for running work at the same gate as the Restart button and the agent's
 * apply_update (update-restart-gate.ts), and "Restart now" and "Cancel" are that
 * button's own two ways out. The phone sends nothing but the press, and with
 * "Restart now" the stamp of the work it showed: it can't name a version, a source
 * or a path.
 *
 * A phone loses its link when the app restarts, so it can't be told how that
 * went. The run is therefore on record in the data dir, and the next server says
 * whether the update is in, judged by the commit it runs. What it runs is read
 * once, at boot: an update lands in the files long before it is running.
 *
 * Without the desktop app (a server install, a browser over `npm start`) nothing
 * can bring the app back, so an update can't be started from the phone there.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { redactCredentials } from "./security/secrets/credentials.js";
import { desktopBridgeAvailable, desktopRelaunchApp } from "./desktop-bridge.js";
import { inboxUpdateFromPhone } from "./inbox/producers.js";
import { getLaxDir } from "./lax-data-dir.js";
import { isLocalOnlyMode, registerLocalOnlyTeardown } from "./local-only-policy.js";
import { createLogger } from "./logger.js";
import { askForRestartReport, restartAndReport } from "./restart-notify.js";
import { safeErrorMessage } from "./server-utils.js";
import { readInterruptedUpdate } from "./update-interrupted.js";
import { isInstallingUpdate, updateProgress, whileInstalling } from "./update-progress.js";
import {
  canCancelPhoneRestart, cancelPhoneRestart, describeRunningWork, isIdle, pendingRestart, restartNow, restartUnderWay,
  restartWhenIdle, runningWork, workStamp, type RunningWork,
} from "./update-restart-gate.js";
import { applyUpdateNow, checkForUpdate, sourceCommit, sourceIncludes, type UpdateCheckResult } from "./update-service.js";
import { atomicWriteFileSync } from "./util/json-store.js";

const logger = createLogger("update-from-phone");

/** As long as the agent's own apply_update gives a relaunch before it is late. */
const RELAUNCH_BUDGET_MS = 300_000;
/** A relaunch the desktop app took but never carried out is over after this. */
const RELAUNCH_TAKES_MS = 2 * 60_000;
/** A check goes to the network and can outlast what the phone waits for an answer (15 s). */
export const CHECK_WAIT_MS = 8_000;

export const NO_DESKTOP_APP = "Local Agent X runs without its desktop app on this computer, so it can't close and reopen by itself. Update it on the computer.";

/** A version as both apps name it: many updates share a version number, so the commit tells them apart. */
export interface InstalledVersion { version: string; commit: string }

/** How a run the phone started ended, in the words the phone shows. */
export interface PhoneUpdateOutcome { result: "updated" | "current" | "failed" | "unknown"; reason?: string }

export interface PhoneUpdateStatus {
  /** `installed`: in the files, and starts at the next restart. */
  state: "checking" | "current" | "available" | "installing" | "installed" | "waiting" | "restarting" | "check-failed";
  /** This server process: another one answers after a restart. */
  bootId: string;
  /** What is running, which is not what is in the files once an update landed. */
  running: InstalledVersion;
  /** The update on offer. */
  next?: InstalledVersion;
  /** The phone's run under way. */
  runId?: string;
  progress?: { label: string; percent: number; stepNumber?: number; stepCount?: number };
  /** What a restart now would cut off; "Restart now" sends the stamp back. */
  work?: RunningWork & { stamp: string };
  canCancel?: boolean;
  /** Why the check failed. */
  reason?: string;
  /** Why an update can't be started from the phone here. */
  cannot?: string;
  /** This kind of install may need someone at the computer to open it again. */
  mayNotReopen?: true;
  /** The desktop app around the code is too old as well: installed on the computer. */
  shellOutdated?: true;
  /** The last run a phone started. */
  last?: PhoneUpdateOutcome & { id: string };
}

interface RunRecord { id: string; at: number; from: string; to?: string; outcome?: PhoneUpdateOutcome }

const bootId = randomUUID();
let booted: Promise<{ running: InstalledVersion; commit: string }> | null = null;
let record: RunRecord | null = null;
/** The install under way, from the press on. */
let installing: Promise<void> | null = null;

const recordPath = (): string => join(getLaxDir(), "update-from-phone.json");

function readRecord(): RunRecord | null {
  try {
    const value = JSON.parse(readFileSync(recordPath(), "utf-8")) as Partial<RunRecord> | null;
    return typeof value?.id === "string" && typeof value.from === "string" && typeof value.at === "number" ? value as RunRecord : null;
  } catch {
    return null; // no phone has started one
  }
}

function keep(next: RunRecord): void {
  record = next;
  try { atomicWriteFileSync(recordPath(), JSON.stringify(next)); }
  catch (e) { logger.warn(`the phone's update could not be put on record, so the next start can't say how it went: ${(e as Error).message}`); }
}

function packageVersion(): string {
  try { return (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8")) as { version?: string }).version ?? ""; }
  catch { return ""; }
}

const short = (commit: string): string => commit.slice(0, 7);

/** What a run that was cut off by a restart came to, from the commit now running. */
export function judgePhoneUpdate(
  run: Pick<RunRecord, "from" | "to">,
  found: { commit: string; includes: boolean | null; undone: string | undefined },
): PhoneUpdateOutcome {
  const { commit, includes, undone } = found;
  const isOld = commit !== "" && commit === run.from;
  if (!run.to) {
    return isOld || undone
      ? { result: "failed", reason: "Local Agent X closed before the update was installed. It is on the version it had before." }
      : { result: "unknown", reason: "Local Agent X closed before the update was finished, and it could not tell whether the update is in." };
  }
  if (commit === run.to || (commit !== "" && includes === true)) return { result: "updated" };
  if (isOld || undone?.startsWith(short(run.to))) {
    return { result: "failed", reason: "The update was undone when Local Agent X started again. It is on the version it had before." };
  }
  return { result: "unknown", reason: "Local Agent X started again, but it could not tell whether the update is in." };
}

async function readAtBoot(): Promise<{ running: InstalledVersion; commit: string }> {
  const version = packageVersion();
  const commit = await sourceCommit().catch(() => null) ?? "";
  record = readRecord();
  if (record && !record.outcome) {
    const outcome = judgePhoneUpdate(record, {
      commit,
      includes: record.to ? await sourceIncludes(record.to) : null,
      undone: readInterruptedUpdate()?.targetVersion,
    });
    keep({ ...record, outcome });
    logger.info(`the update a phone started: ${outcome.result}`);
  }
  return { running: { version, commit: short(commit) }, commit };
}

/** The server listens: note what runs, before any update can change the files,
 *  and work out how the phone's last run went. */
export function notePhoneUpdateAtBoot(): Promise<unknown> {
  // Local-only mode cuts the phone off, and with it the phone's Cancel: its
  // restart goes too, and the update starts at the next one.
  registerLocalOnlyTeardown("phone-update-restart", () => { cancelPhoneRestart(); });
  return booted ??= readAtBoot();
}

const atBoot = (): NonNullable<typeof booted> => booted ??= readAtBoot();

/** Whatever went wrong, in the desktop's words without its folders or keys. */
const words = (detail: string): string => redactCredentials(safeErrorMessage(detail));

/** The files hold another version than the one running. */
async function restartOwed(runningCommit: string): Promise<string | null> {
  const inFiles = await sourceCommit().catch(() => null);
  return inFiles && runningCommit && inFiles !== runningCommit ? inFiles : null;
}

/** An install, a restart waiting, or one on its way: a press starts nothing beside it. */
function underWay(): "installing" | "waiting" | "restarting" | null {
  if (installing || isInstallingUpdate()) return "installing";
  if (pendingRestart() === "app") return isIdle(runningWork()) ? "restarting" : "waiting";
  return restartUnderWay(RELAUNCH_TAKES_MS) === "app" ? "restarting" : null;
}

/** The check under way, one for every phone that asks meanwhile. */
let checking: Promise<UpdateCheckResult> | null = null;

/** The check's answer, or null while it is still out: the phone asks again. */
async function checkInTime(): Promise<UpdateCheckResult | null> {
  checking ??= checkForUpdate().finally(() => { checking = null; });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), CHECK_WAIT_MS); });
  return Promise.race([checking, late]).finally(() => clearTimeout(timer));
}

export async function phoneUpdateStatus(): Promise<PhoneUpdateStatus> {
  const { running, commit } = await atBoot();
  const base = {
    bootId, running, work: { ...runningWork(), stamp: workStamp() },
    ...(desktopBridgeAvailable() ? {} : { cannot: NO_DESKTOP_APP }),
    ...(process.platform === "linux" ? { mayNotReopen: true as const } : {}),
    ...(record && !record.outcome ? { runId: record.id } : {}),
    ...(record?.outcome ? { last: { id: record.id, ...record.outcome } } : {}),
  };
  const active = underWay();
  if (active === "installing") {
    const { mode, label, percent, stepNumber, stepCount } = updateProgress(false);
    return { ...base, state: active, ...(mode === "installing" ? { progress: { label, percent, stepNumber, stepCount } } : {}) };
  }
  if (active) return { ...base, state: active, canCancel: canCancelPhoneRestart() };

  const check = await checkInTime();
  if (!check) return { ...base, state: "checking" };
  const shell = check.nativeUpdateRequired ? { shellOutdated: true as const } : {};
  if (!check.error && check.updateAvailable) {
    return { ...base, ...shell, state: "available", next: { version: check.remoteVersion, commit: short(check.remoteCommit) } };
  }
  if (await restartOwed(commit)) return { ...base, ...shell, state: "installed" };
  return check.error ? { ...base, state: "check-failed", reason: words(check.error) } : { ...base, ...shell, state: "current" };
}

/** Relaunch once nothing is running; the next server reports it in the inbox.
 *  Not in local-only mode, turned on meanwhile: the phone could not cancel it. */
function restartToFinish(from: string, to: string): void {
  if (isLocalOnlyMode()) return;
  askForRestartReport({}, { reason: `update to ${short(to)}`, update: { from: short(from), to: short(to) } });
  restartWhenIdle({ kind: "app", fromPhone: true, restart: () => restartAndReport(RELAUNCH_BUDGET_MS, desktopRelaunchApp) });
}

async function install(run: RunRecord, started: Promise<{ commit: string }>): Promise<void> {
  const finish = (outcome: PhoneUpdateOutcome): void => {
    keep({ ...run, outcome });
    logger.info(`the update a phone started: ${outcome.result}${outcome.reason ? ` (${outcome.reason})` : ""}`);
  };
  try {
    const { commit } = await started;
    run.from = commit;
    keep(run);
    inboxUpdateFromPhone(run.id);
    // One that is in the files already, and is the newest, only needs the restart.
    const check = await checkForUpdate();
    const isNewest = !check.updateAvailable && await restartOwed(commit) !== null;
    if (!isNewest) {
      const applied = await applyUpdateNow();
      if (!applied.ok) return finish({ result: "failed", reason: words(applied.detail) });
    }
    const landed = await sourceCommit();
    if (!landed) return finish({ result: "unknown", reason: "The update is installed, but its version could not be read. Restart Local Agent X on the computer." });
    if (landed === commit) return finish({ result: "current" });
    run.to = landed;
    keep(run);
    restartToFinish(commit, landed);
  } catch (e) {
    finish({ result: "failed", reason: words(e instanceof Error ? e.message : String(e)) });
  }
}

/** The phone's "Update desktop". A second press, from this phone or another,
 *  finds the first one's run. Null, or why it can't be started. */
export function startUpdateFromPhone(): string | null {
  if (!desktopBridgeAvailable()) return NO_DESKTOP_APP;
  if (underWay()) return null;
  if (restartUnderWay(RELAUNCH_TAKES_MS)) return "Local Agent X is restarting. Try again in a moment.";
  const run: RunRecord = { id: randomUUID(), at: Date.now(), from: "" };
  record = run;
  installing = whileInstalling(() => install(run, atBoot().then((found) => { record = run; return found; }))).finally(() => { installing = null; });
  return null;
}

/** "Restart now": over the work still running, as long as it is no more than what
 *  the phone showed. Refused for more, the phone reads the new list and asks again. */
export function restartNowFromPhone(shown: string): { error: string; moreRunning?: true } | null {
  const outcome = pendingRestart() === "app" ? restartNow(shown) : "none";
  switch (outcome) {
    case "restarting": return null;
    case "none": return { error: "No restart is waiting." };
    case "installing": return { error: "An update is being installed. The restart waits until it is in." };
    case "more": return { error: `More is running by now (${describeRunningWork(runningWork())}), so nothing was cut off.`, moreRunning: true };
  }
}

/** "Cancel": the update stays installed and starts at the next restart. */
export function cancelRestartFromPhone(): string | null {
  if (cancelPhoneRestart()) return null;
  return pendingRestart() === "app" ? "Something else on the computer is waiting for this restart too, so it can't be cancelled from here." : "No restart is waiting.";
}

/** Test seam: the process ends, and what is in memory with it. */
export function _forgetPhoneUpdateForTest(): void {
  booted = null;
  record = null;
  installing = null;
  checking = null;
}

/** Test seam: settles when the install under way does. */
export const _phoneInstallForTest = (): Promise<void> => installing ?? Promise.resolve();
