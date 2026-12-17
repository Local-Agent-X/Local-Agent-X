/**
 * Which calls get the commanded shell (commanded-shell.ts): a call in a chat
 * turn the owner is commanding under Agent in Command, read from the call's
 * own session and context, never from a flag the model could set.
 */
import { commandedTurn, type WorkRef } from "../../autonomy/agent-in-command.js";
import type { CommandedShell } from "./commanded-shell.js";
import { loadEgressMode } from "./security-config.js";

/** What the shell may do for this call's work, or undefined: not a turn the owner commands. */
export function commandedShellFor(ref: Pick<WorkRef, "sessionId" | "callContext">): CommandedShell | undefined {
  if (!commandedTurn(ref)) return undefined;
  return { network: loadEgressMode() !== "strict" };
}
