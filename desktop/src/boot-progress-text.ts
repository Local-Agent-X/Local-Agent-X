// The splash's words for a long boot step (contract/boot-status.ts), in plain
// language: what is happening, how far it is, roughly how long is left, and
// that closing the app now would only make it take longer.

import type { BootStatus } from "./contract/boot-status.js";

export interface BootProgressText {
  status: string;
  hint: string;
  /** 0..1 for the progress bar; null hides it. */
  fraction: number | null;
}

const KEEP_OPEN = "Please don't close Local Agent X.";

function n(value: number): string { return value.toLocaleString("en-US"); }

/** "about 3 minutes left", "less than a minute left", or "" with no estimate. */
export function timeLeft(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "less than a minute left";
  return minutes === 1 ? "about 1 minute left" : `about ${minutes} minutes left`;
}

export function describeBootStatus(s: BootStatus, remainingMs: number | null): BootProgressText {
  const left = timeLeft(remainingMs);
  const fraction = s.total > 0 ? s.done / s.total : null;
  if (s.task === "update-finish") {
    return { status: "Finishing an update…", hint: `Installing the components it needs. ${KEEP_OPEN}`, fraction: null };
  }
  const undoing = "Undoing an update that didn't finish";
  if (s.phase === "verifying") {
    const step = left ? ` · ${left} for this step, then the files are restored` : "";
    return { status: `${undoing} — checking ${n(s.done)} of ${n(s.total)} saved files`, hint: `${KEEP_OPEN}${step}`, fraction };
  }
  if (s.phase === "restoring") {
    return { status: `${undoing} — restoring ${n(s.done)} of ${n(s.total)} files`, hint: left ? `${left}. ${KEEP_OPEN}` : KEEP_OPEN, fraction };
  }
  return { status: `${undoing} — almost done`, hint: KEEP_OPEN, fraction: null };
}

/** The Repair offer once a step stopped moving: what stopped, and what
 *  Repair does to it. */
export function describeStall(s: BootStatus): { status: string; hint: string } {
  const where = s.total > 0 ? ` at ${n(s.done)} of ${n(s.total)} files` : "";
  if (s.task === "update-finish") {
    return {
      status: "Finishing the update has stopped",
      hint: `Nothing has moved for a while. Repair relaunches Local Agent X, which tries the finish again; if it fails, the update is undone.`,
    };
  }
  return {
    status: `Undoing the update has stopped${where}`,
    hint: "Nothing has moved for a while. Repair relaunches Local Agent X, and the undo carries on from the last files it saved — it does not start over.",
  };
}
