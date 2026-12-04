/**
 * The owner's hands on the device: the app's Android tab (public/js/android-tab.js)
 * starts an emulator and taps, swipes and types on the mirrored screen through
 * the same handlers the agent's `android` tool runs, behind the same SDK gate.
 * The tab once called src/android/ directly with its own arguments, and had no
 * way to touch the screen at all (2026-12-03); one path keeps what a tap means,
 * and which AVD "Start Emulator" boots, the same for both.
 *
 * The device-hold gate is not run: it decides which chat's agent drives a
 * device, and the owner at the screen is not a chat. Their tap goes through
 * whichever agent holds it, as a hand on a phone would.
 */

import type { ToolResult } from "../../types.js";
import { sdkReadinessGate } from "./gates.js";
import { handleStartEmulator } from "./devices.js";
import { handleTap, handleSwipe, handleTypeText, handleKeyEvent } from "./interact.js";
import { err } from "../result-helpers.js";

const OWNER_ACTIONS: Record<string, (args: Record<string, unknown>) => Promise<ToolResult>> = {
  start_emulator: handleStartEmulator,
  tap: handleTap,
  swipe: handleSwipe,
  type_text: handleTypeText,
  key_event: handleKeyEvent,
};

/** The actions the tab may run; anything else is refused by name. */
export const ANDROID_OWNER_ACTIONS = Object.keys(OWNER_ACTIONS);

/** Run one of the agent's `android` actions for the owner. `args` takes the
 *  tool's own argument names (`device`, `x`, `y`, `x2`, `y2`, `text`, `key`,
 *  `avd_name`). */
export async function runOwnerAndroidAction(action: string, args: Record<string, unknown>): Promise<ToolResult> {
  const handler = OWNER_ACTIONS[action];
  if (!handler) return err(`Unknown action "${action}". The tab can run: ${ANDROID_OWNER_ACTIONS.join(", ")}.`);
  try {
    return sdkReadinessGate(action) ?? await handler(args);
  } catch (e) {
    return err(`Android error: ${(e as Error).message}`);
  }
}
