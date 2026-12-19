// The splash watchdog. While the splash is up it reads the server's boot
// status (boot-progress.ts) once a second and either shows that step's
// progress or, when nothing reports, keeps the old rule: offer Repair once
// the boot has been quiet for SPLASH_RECOVERY_GRACE_MS. Repair is offered for
// a reporting step only once it has stopped moving, never on a clock while it
// moves, and is taken down again if the step starts moving.
//
// The splash poll in window.ts keeps running underneath: a server that comes
// up navigates straight past whatever this shows.

import { bootProgress, readBootStatus } from "./boot-progress";
import { describeBootStatus, describeStall } from "./boot-progress-text";
import { hideSplashRecovery, setSplashHint, setSplashProgress, setSplashStatus, showSplashRecovery } from "./splash-recovery";
import { isOnSplash } from "./window";

export const SPLASH_RECOVERY_GRACE_MS = 5 * 60_000;
const POLL_MS = 1_000;

/** What the splash should show now. Pure, for the watchdog's tests. */
export type SplashAction =
  | { kind: "progress"; status: string; hint: string; fraction: number | null }
  | { kind: "stalled"; status: string; hint: string }
  | { kind: "slow" }
  | { kind: "wait" };

/** `quietSince`: when a step last moved, or the launch began. */
export function decideSplash(now: number, quietSince: number): SplashAction {
  const status = bootProgress.current();
  if (status && bootProgress.advancing(now)) {
    return { kind: "progress", ...describeBootStatus(status, bootProgress.remainingMs()) };
  }
  if (status) return { kind: "stalled", ...describeStall(status) };
  return now - quietSince > SPLASH_RECOVERY_GRACE_MS ? { kind: "slow" } : { kind: "wait" };
}

export function watchBootProgress(): void {
  const since = Date.now();
  let quietSince = since;
  let recoveryShown = false;
  let painted = false;
  const timer = setInterval(() => {
    if (!isOnSplash()) { clearInterval(timer); return; }
    const now = Date.now();
    bootProgress.observe(readBootStatus(since), now);
    const action = decideSplash(now, quietSince);
    if (action.kind === "progress") {
      quietSince = now;
      if (recoveryShown) { hideSplashRecovery(); recoveryShown = false; }
      setSplashStatus(action.status);
      setSplashHint(action.hint);
      setSplashProgress(action.fraction);
      painted = true;
      return;
    }
    if (painted && action.kind !== "stalled") {
      // The step ended; the rest of the boot is the usual few seconds.
      setSplashProgress(null);
      setSplashStatus("Starting…");
      setSplashHint("");
      painted = false;
    }
    if (recoveryShown || action.kind === "wait") return;
    setSplashProgress(null);
    if (action.kind === "stalled") showSplashRecovery(action.status, action.hint);
    else {
      showSplashRecovery(
        "Still starting…",
        "This is taking longer than usual. It will continue automatically when the server responds — or click Repair to reset and relaunch.",
      );
    }
    recoveryShown = true;
  }, POLL_MS);
}
