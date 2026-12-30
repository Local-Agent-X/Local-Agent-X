import type { ToolDefinition, ToolResult } from "../types.js";
import { desktopBridgeAvailable, desktopRestartServer } from "../desktop-bridge.js";
import { askForRestartReport, restartAndReport } from "../restart-notify.js";
import { sourceCommit } from "../update-service.js";
import { recentlyDone, markDone } from "./idempotency.js";
import { operationIdOf } from "../tool-execution/internal-args.js";
import { describeRunningWork, isIdle, restartWhenIdle, runningWork } from "../update-restart-gate.js";

const RESTART_COOLDOWN_MS = 60_000;

export const restart: ToolDefinition = {
  name: "restart",
  description:
    "Restart the LAX server to pick up new code (after a self_edit, a git pull, " +
    "or a config change that needs a reload). It waits until no other work is " +
    "running, then the server goes down briefly and " +
    "the app reports in the chat you asked from when it's back up. Only works in " +
    "the desktop app. " +
    "Use when the user asks to restart / reload / 'pick up new code'. For a " +
    "platform UPDATE use apply_update instead (it restarts for you).",
  parameters: {
    type: "object",
    properties: { reason: { type: "string", description: "Short reason shown in the back-up report, e.g. 'pick up new code'." } },
    required: [],
  },
  async execute(args: Record<string, unknown>): Promise<ToolResult> {
    if (!desktopBridgeAvailable()) {
      return { content: "Can't self-restart: not running under the desktop app (no relaunch supervisor). Restart manually, or run with npm run dev:supervised.", isError: true };
    }
    // Cooldown so an injected "restart yourself" can't loop the app.
    if (recentlyDone("restart", "global", RESTART_COOLDOWN_MS)) {
      return { content: "A restart was just triggered moments ago — skipping to avoid a restart loop. Try again in a minute if it's really needed.", isError: true };
    }
    const reason = String(args.reason || "pick up new code").slice(0, 120);
    markDone("restart", "global", "triggered");
    const where = askForRestartReport(args, { reason, commit: await sourceCommit() ?? undefined });
    // Waits for running work, this reply included (update-restart-gate.ts); the
    // back-up report's clock starts when it really goes down.
    restartWhenIdle({
      kind: "server",
      restart: () => restartAndReport(120_000, desktopRestartServer),
    });
    const others = runningWork(operationIdOf(args));
    const when = isIdle(others) ? "now" : `once nothing else is running (right now: ${describeRunningWork(others)}), so nothing is cut off`;
    return { content: `Restarting the server ${when} to ${reason}. ${where ? `The app will report ${where} when it's back up` : "No report will follow when it's back up: the request for one could not be saved"} (usually ~10–30s).` };
  },
};

export const restartTools: ToolDefinition[] = [restart];
