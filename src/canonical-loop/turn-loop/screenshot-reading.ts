// The screenshot the render probe took, and the one model that reads it.
//
// The render probe (render-verify.ts) loads the app and hands back what the
// page itself reported. That is observed, and render-verify sends it back as
// fact. What a vision model makes of the picture is a reading: until
// 2026-12-13 its "looks broken" was pushed into the same list as the page's
// own errors, and reached the working model as "Preview iframe loaded but
// reported issues ... Fix and re-run." with nothing saying a model had judged
// it. So the probe only leaves the picture here, and the design-verify gate,
// an inferred gate, has it read: "looks broken" and the design score both
// reach the working model in the screenshot judge's note
// (decide-outcome-gate-contract.ts READERS).
//
// The judge is injected at bootstrap, as the render probe is, so this module
// imports no vision or provider code. Per-op state clears on op terminal via
// clearScreenshotStateForOp (state-machine.ts).

import { getDesignSpec, recordDesignVerdict, type DesignScore } from "./design-verify.js";
import type { Raised } from "./decide-outcome-gate-contract.js";

export interface ScreenshotVerdict {
  ok: boolean;
  reason: string;
  design?: DesignScore;
}
export type ScreenshotJudgeFn = (pngB64: string, appDescription: string, designSpec?: string) => Promise<ScreenshotVerdict | null>;

/** The same two passes render-verify gave this verdict while it carried it. */
const MAX_BROKEN_RETRIES = 2;

const SHOTS = new Map<string, { pngB64: string; appDescription: string }>();
const BROKEN_RETRIES = new Map<string, number>();
let judge: ScreenshotJudgeFn | null = null;

export function setScreenshotJudge(fn: ScreenshotJudgeFn | null): void {
  judge = fn;
}

/** Leave the picture of a page that loaded without reporting an error. */
export function recordScreenshot(opId: string, pngB64: string, appDescription: string): void {
  SHOTS.set(opId, { pngB64, appDescription });
}

/** The app changed: a picture of how it used to look is no longer its picture. */
export function dropScreenshot(opId: string): void {
  SHOTS.delete(opId);
}

export function clearScreenshotStateForOp(opId: string): void {
  SHOTS.delete(opId);
  BROKEN_RETRIES.delete(opId);
}

/** Test-only — drop all per-op screenshot state and the registered judge. */
export function _resetScreenshotState(): void {
  SHOTS.clear();
  BROKEN_RETRIES.clear();
  judge = null;
}

/**
 * Have the op's pending picture read, once. A picture the judge calls broken
 * comes back as what it raised (capped); otherwise its design score is left
 * for runDesignVerifyGate. No picture, no judge, or a judge that fails or
 * abstains is no reading.
 */
export async function readScreenshot(opId: string): Promise<Raised | null> {
  const shot = SHOTS.get(opId);
  if (!shot || !judge) return null;
  SHOTS.delete(opId);
  let verdict: ScreenshotVerdict | null;
  try {
    verdict = await judge(shot.pngB64, shot.appDescription, getDesignSpec(opId));
  } catch {
    return null;
  }
  if (!verdict) return null;
  if (verdict.ok) {
    if (verdict.design) recordDesignVerdict(opId, verdict.design);
    return null;
  }
  const spent = BROKEN_RETRIES.get(opId) ?? 0;
  if (spent >= MAX_BROKEN_RETRIES) return null;
  BROKEN_RETRIES.set(opId, spent + 1);
  return { points: [`looks broken: ${verdict.reason}`] };
}
