/**
 * A job whose provider is not connected. Nothing ran, so it is no failed run: it counts toward
 * no pause, uses up no one-time job and is not retried on a timer. The job is held, its schedule
 * starts nothing meanwhile, and it runs once when the run itself could start again (the caller
 * asks the run's own resolver), however many runs it missed. Not when its next run is less than
 * an hour off, and not a one-time job over a day late: the inbox offers that one instead.
 *
 * Holds are this computer's own (held-jobs.json, outside the synced cron folder): another one may
 * have the provider connected. Pausing the job, or another time for it, ends its hold.
 */
import { join } from "node:path";
import { ProviderNotConnectedError, providerLabel } from "../agent-request/unattended-provider.js";
import { inboxHeldJobsUnreadable, inboxJobMissed, inboxJobResult } from "../inbox/producers.js";
import { createLogger } from "../logger.js";
import { tellWorkWaits } from "../providers/waiting-work.js";
import { createJsonStore, isFileContentionError } from "../util/json-store.js";
import type { CronJob } from "./cron-service-types.js";
import type { CronService } from "./cron-service.js";
import { countIntervalFrom } from "./interval-count.js";
import { newRunId } from "./run-history.js";

const logger = createLogger("cron-held");
const NEXT_RUN_IS_SOON_MS = 60 * 60_000;
const TOO_LATE_MS = 24 * 60 * 60_000;

interface Hold {
  provider: string;
  /** When the first run it is owed was due. */
  since: string;
  /** The time it was held for. */
  schedule: string;
  tz: string;
  /** Its one run has begun. Still here at a later start of the app: that run was cut off. */
  startedAt?: string;
}
type Holds = Record<string, Hold>;

const isHold = (value: unknown): value is Hold => {
  const { provider, since, schedule, tz, startedAt } = (value ?? {}) as Partial<Record<keyof Hold, unknown>>;
  return [provider, schedule, tz].every((field) => typeof field === "string") && typeof since === "string" && !Number.isNaN(Date.parse(since))
    && (startedAt === undefined || typeof startedAt === "string");
};

const WAITING = "Waiting for ";

/** What is known beside the file: what it last said, and the changes it could not take (null: no hold). */
interface Kept { read?: Holds; unsaved: Map<string, Hold | null> }
const kept = new WeakMap<CronService, Kept>();

function keptOf(svc: CronService): Kept {
  const its = kept.get(svc) ?? { unsaved: new Map() };
  kept.set(svc, its);
  return its;
}

const withUnsaved = (holds: Holds, { unsaved }: Kept): Holds =>
  Object.fromEntries(Object.entries({ ...holds, ...Object.fromEntries(unsaved) }).filter((entry): entry is [string, Hold] => entry[1] !== null));

/** The holds as they stand. While the file cannot be read: as it last said. */
function readHolds(svc: CronService): Holds {
  const its = keptOf(svc);
  if (its.unsaved.size > 0) saveUnsaved(svc, false);
  its.read = fileHolds(svc, its.read === undefined) ?? its.read;
  return withUnsaved(its.read ?? {}, its);
}

/** The holds in the file that make sense; null when it cannot be read just now. Damage is told once:
 *  what is left is written back. */
function fileHolds(svc: CronService, waitsForLock: boolean): Holds | null {
  let damaged: string | undefined;
  let isUnread = false;
  const store = createJsonStore<{ holds: unknown }>(join(svc.getDataDir(), "held-jobs.json"), {
    defaults: () => ({ holds: null }), onDamaged: (raw) => { damaged = raw; }, onUnreadable: () => { isUnread = true; }, waitsForLock,
  });
  const { holds } = store.load();
  if (isUnread) return null;
  const all = Object.entries(holds ?? {});
  const good = all.filter((entry): entry is [string, Hold] => isHold(entry[1]));
  if (damaged === undefined && good.length < all.length) damaged = JSON.stringify(Object.fromEntries(all.filter(([, hold]) => !isHold(hold))));
  const read = Object.fromEntries(good);
  if (damaged === undefined) return read;
  if (!writeHolds(svc, read)) return null;
  tellDamaged(svc, damaged, read);
  return read;
}

/** Returns whether the file took it: another program may have it open. */
function writeHolds(svc: CronService, holds: Holds): boolean {
  try {
    createJsonStore<{ holds: Holds }>(join(svc.getDataDir(), "held-jobs.json"), { defaults: () => ({ holds: {} }) }).save({ holds });
    keptOf(svc).read = holds; // what a read would say now, should the next one find the file locked
    return true;
  } catch (e) {
    if (isFileContentionError(e)) return false;
    throw e;
  }
}

/** Write the changes the file does not have yet, never over holds that could not be read. */
function saveUnsaved(svc: CronService, waitsForLock: boolean): boolean {
  const its = keptOf(svc);
  const inFile = fileHolds(svc, waitsForLock);
  if (inFile === null || !writeHolds(svc, withUnsaved(inFile, its))) return false;
  its.unsaved.clear();
  return true;
}

/** Returns whether the file has it now. If not, the file is left as it is, and the next look tries again. */
function changeHold(svc: CronService, jobId: string, hold: Hold | null): boolean {
  keptOf(svc).unsaved.set(jobId, hold);
  const isSaved = saveUnsaved(svc, true);
  if (!isSaved) logger.error(`[cron] held-jobs.json is in use, so ${hold ? "the hold" : "the end of the hold"} of job ${jobId} is not saved yet`);
  return isSaved;
}

/** Which jobs: those the damaged text still names, and those that say they wait and have no hold left. */
function tellDamaged(svc: CronService, raw: string, read: Holds): void {
  const lost = svc.list().filter(({ id, lastStatus, lastErrorMessage }) =>
    !Object.hasOwn(read, id) && (raw.includes(id) || (lastStatus === "skipped" && lastErrorMessage?.startsWith(WAITING))));
  logger.error(`[cron] held-jobs.json could not be read; its jobs will not catch up: ${lost.map(({ name, id }) => `${name} (${id})`).join(", ") || "not known which"}`);
  inboxHeldJobsUnreadable(lost.map(({ name }) => name), new Date().toISOString());
}

export function dropHold(svc: CronService, jobId: string): void {
  const isHeldNow = Object.hasOwn(readHolds(svc), jobId);
  if (isHeldNow || keptOf(svc).read === undefined) changeHold(svc, jobId, null);
}

/** The job's hold, if it still stands for the job as it is now; one that does not is dropped. */
function holdOf(svc: CronService, job: CronJob): Hold | undefined {
  const hold = readHolds(svc)[job.id];
  if (!hold) return undefined;
  if (job.enabled && hold.schedule === job.schedule && hold.tz === (job.tz || "")) return hold;
  dropHold(svc, job.id);
  return undefined;
}

export const isHeld = (svc: CronService, job: CronJob): boolean => holdOf(svc, job) !== undefined;

/** The providers jobs are held for. */
export const providersHeldFor = (svc: CronService): Set<string> =>
  new Set(svc.list().flatMap((job) => { const hold = holdOf(svc, job); return hold && !hold.startedAt ? [hold.provider] : []; }));

/** The user runs the job by hand: on record before it begins, so that quitting during it does not
 *  run it again. holdUnlessRan and wasScheduledRun take that back when it is still owed its run. */
export function noteRunByHand(svc: CronService, job: CronJob): void {
  const hold = holdOf(svc, job);
  if (hold) changeHold(svc, job.id, { ...hold, startedAt: new Date().toISOString() });
}

/** The run by hand got nowhere: the job is owed its run as before. */
function oweAgain(svc: CronService, job: CronJob, { startedAt, ...hold }: Hold): void {
  if (startedAt) changeHold(svc, job.id, hold);
}

/** Whether this start may go ahead: a held job waits for startHeldJobs, or for the user's Run now. */
export const mayRunWhileHeld = (svc: CronService, job: CronJob, opts: { manual: boolean; isHeldStart?: boolean }): boolean =>
  opts.manual || opts.isHeldStart === true || !isHeld(svc, job);

/**
 * A run that threw `failure` never ran for want of a sign-in: hold the job and return true. False for
 * any other failure, and for a sign-in that could not be renewed for want of a network, which is a
 * failed run like any other unless the job is held already. A "Run now" is answered with why, and
 * holds nothing; nor does the run of a job given another time meanwhile, which has that one to come.
 */
export function holdUnlessRan(svc: CronService, job: CronJob, failure: unknown, run: { manual: boolean; scheduledAt: string; isMoved: boolean }): boolean {
  const before = holdOf(svc, job);
  if (!(failure instanceof ProviderNotConnectedError) || (failure.isInterrupted && !before)) return false;
  const label = providerLabel(failure.provider);
  const isToHold = !run.manual && !run.isMoved;
  svc.transientRetryCount.delete(job.id);
  if (run.manual && before) oweAgain(svc, job, before);
  if (isToHold) changeHold(svc, job.id, { provider: failure.provider, since: before?.since ?? run.scheduledAt, schedule: job.schedule, tz: job.tz || "" });
  job.lastStatus = run.manual ? "error" : "skipped";
  job.lastErrorMessage = !isToHold ? failure.message
    : `${WAITING}${label}, which isn't connected. Connect ${label} in Settings → AI & Models, or pick another provider.`;
  svc.saveJobs();
  if (isToHold) tellWorkWaits(failure.provider, "job");
  if (isToHold && before) return true;
  const now = new Date().toISOString();
  svc.history.append({
    id: newRunId(), jobId: job.id, jobName: job.name, scheduledAt: run.scheduledAt, startedAt: now, finishedAt: now,
    durationMs: 0, status: job.lastStatus, manual: run.manual, errorMessage: job.lastErrorMessage,
  });
  // The Run now of a missed job was its one offer: it is made again.
  if (run.manual && job.once && !job.enabled) inboxJobMissed({ jobId: job.id, name: job.name, why: failure.message });
  logger.warn(`[cron] Job ${job.name} (${job.id}) did not run: ${failure.message}`);
  return true;
}

/** The job ran: nothing is owed any more. Returns whether the run was the one the schedule called for. */
export function wasScheduledRun(svc: CronService, job: CronJob, manual: boolean): boolean {
  const hold = holdOf(svc, job);
  if (!hold) return !manual;
  if (manual && job.lastStatus !== "success") { oweAgain(svc, job, hold); return false; }
  dropHold(svc, job.id);
  return true;
}

/** The one-time job does not run by itself any more: switched off, and the user is asked. */
function endOneTime(svc: CronService, job: CronJob, why: string): void {
  job.lastErrorMessage = why;
  job.finished = true;
  if (job.enabled) svc.toggle(job.id);
  else svc.saveJobs();
  inboxJobMissed({ jobId: job.id, name: job.name, why });
}

/** Its one run was cut off by the app ending. It may have done part of its work, so it is not
 *  repeated: its history says so, and the inbox. */
function endCutOff(svc: CronService, job: CronJob, startedAt: string): void {
  dropHold(svc, job.id);
  countIntervalFrom(job, startedAt);
  job.lastRun = startedAt;
  job.lastStatus = "error";
  job.lastErrorMessage = "Local Agent X stopped while this was running.";
  const why = `${job.lastErrorMessage} It may have done part of its work.`;
  const finishedAt = new Date().toISOString();
  svc.history.append({
    id: newRunId(), jobId: job.id, jobName: job.name, scheduledAt: startedAt, startedAt, finishedAt,
    durationMs: 0, status: "error", manual: false, errorMessage: job.lastErrorMessage,
  });
  if (job.once) return endOneTime(svc, job, why);
  svc.saveJobs();
  inboxJobResult({ label: `Scheduled job "${job.name}"`, outcome: "failed", summary: why, key: `cron-failed:${job.id}` });
}

/** True when the held job is not to run by itself, with or without its provider. */
function isSettledWithoutRunning(svc: CronService, job: CronJob, hold: Hold): boolean {
  if (hold.startedAt) { endCutOff(svc, job, hold.startedAt); return true; }
  // Another computer that shares the job ran it.
  if (job.lastSuccessAt !== undefined && job.lastSuccessAt >= hold.since) { dropHold(svc, job.id); return true; }
  if (!job.once || Date.now() - Date.parse(hold.since) <= TOO_LATE_MS) return false;
  dropHold(svc, job.id);
  endOneTime(svc, job, `It was due ${new Date(hold.since).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" })}, while ${providerLabel(hold.provider)} wasn't connected.`);
  return true;
}

/** Run each held job once, when `canStart` says its run could start now, as far as there is room;
 *  the next pass takes the rest. */
export async function startHeldJobs(svc: CronService, canStart: (job: CronJob) => Promise<boolean>): Promise<void> {
  if (!svc.settings.enabled || !svc.executeHandler) return;
  const isFull = (): boolean => svc.running.size >= svc.settings.maxConcurrent;
  for (const { id } of svc.list()) {
    const held = svc.get(id);
    const hold = held && !svc.isRunning(id) ? holdOf(svc, held) : undefined;
    if (!held || !hold || isSettledWithoutRunning(svc, held, hold)) continue;
    if (isFull() || !(await canStart(held))) continue;
    const job = svc.get(id); // paused, changed, switched off or run by hand while that was asked
    if (!job || !svc.starts.mayStart(job, { manual: false }) || isFull() || svc.isRunning(id) || !isHeld(svc, job)) continue;
    const next = svc.getNextRunAt(job);
    if (!job.once && next !== null && Date.parse(next) - Date.now() <= NEXT_RUN_IS_SOON_MS) {
      dropHold(svc, id);
      job.lastErrorMessage = `Missed while ${providerLabel(hold.provider)} wasn't connected. It runs again at its next time.`;
      svc.saveJobs();
      continue;
    }
    if (!changeHold(svc, id, { ...hold, startedAt: new Date().toISOString() })) {
      changeHold(svc, id, hold); // not on record as begun, so it waits for the next pass
      continue;
    }
    logger.info(`[cron] Running held job ${job.name} (${id}): it can start again`);
    svc.executeJob(job, { manual: false, isHeldStart: true }).catch((e: Error) => logger.error(`[cron] Held job ${id}: ${e.message}`));
  }
}
