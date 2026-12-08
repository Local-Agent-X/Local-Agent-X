// When the agent is driving the real mouse and keyboard (the `computer` tool),
// the desktop app draws a glow around every screen, so whoever is at the
// machine can see that it isn't them moving the cursor. This module paces the
// on/off signal: on at the first action, held while actions keep coming, off
// IDLE_MS after the last one ends, and off at once on the panic hotkey.
// The glow itself is desktop/src/control-glow.ts.
import { desktopSignalComputerControl } from "../desktop-bridge.js";

/** How long the glow stays after the last action: long enough to cover the
 *  screenshot-and-think gap between steps, short enough to clear soon after. */
export const GLOW_IDLE_MS = 6_000;

type Signal = (active: boolean) => unknown;

let signal: Signal = desktopSignalComputerControl;
let active = false;
let inFlight = 0;
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = null;
}

/** Run one mouse or keyboard action with the glow on. */
export async function withControlGlow<T>(action: () => Promise<T>): Promise<T> {
  clearIdle();
  inFlight++;
  if (!active) { active = true; signal(true); }
  try {
    return await action();
  } finally {
    inFlight--;
    if (inFlight === 0 && active) {
      idleTimer = setTimeout(endControlGlow, GLOW_IDLE_MS);
      idleTimer.unref?.();
    }
  }
}

/** Take the glow down now (the panic hotkey, or the idle timer). */
export function endControlGlow(): void {
  clearIdle();
  if (!active) return;
  active = false;
  signal(false);
}

/** Tests: swap the sender and reset state. */
export function _setControlGlowSignalForTest(next: Signal | null): void {
  clearIdle();
  active = false;
  inFlight = 0;
  signal = next ?? desktopSignalComputerControl;
}
