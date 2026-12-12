// Harness-initiated shell commands: the orchestrator running the project's
// own build between turns (build-verify), executing a spec probe
// (spec-probes), running a built project's own structure check at its
// done-claim (structure-check), or installing a spawned agent's worktree
// dependencies before it starts (worktree-deps). The MODEL did not call these, so the model-facing gates —
// policy rules, approval cards, RBAC, the threat engine — don't apply: an
// approval card for a build the harness decided to run would be asking the
// user to approve the harness's own check. Two gates still do, and this seam
// exists so they can't be skipped by calling bashTool.execute directly:
//
//   - the shell kill switch: a user who turned shell access off in Settings
//     → Security gets no shell from the harness either;
//   - the audit trail: every command that runs on the user's machine leaves a
//     hash-chained record, harness or not.
//
// The cage is bashTool's own and applies regardless.
import { bashTool } from "../tools/shell-tool.js";
import { statusOf } from "../tools/result-helpers.js";
import type { ToolResultStatus } from "../types.js";
import { getSetting } from "../settings.js";
import { getSharedAuditTrail } from "../threat/audit-trail.js";
import { getLaxDir } from "../lax-data-dir.js";
import { killSwitchBlock } from "./kill-switch-gates.js";

export interface HarnessCommand {
  command: string;
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Who is running this and why — lands in the audit record. */
  purpose: "build-verify" | "spec-probe" | "structure-check" | "worktree-deps" | "base-deps" | "merge-gate" | "merge-regenerate";
  /** The op the check belongs to, for the audit record. */
  opId: string;
}

export interface HarnessCommandResult {
  /** Clean exit. Anything else — error, timeout, blocked — is false. */
  ok: boolean;
  /** The tool-result status ("ok", "error", "timeout", …); "blocked" when the kill switch refused. */
  status: ToolResultStatus;
  /** The command's exit code from the result's metadata, when it exited. */
  exitCode?: number;
  output: string;
}

export async function executeHarnessCommand(req: HarnessCommand): Promise<HarnessCommandResult> {
  const audit = getSharedAuditTrail(getLaxDir());
  const block = killSwitchBlock("bash", { enableShell: getSetting<boolean>("enableShell") });
  if (block) {
    audit.record({
      sessionId: req.opId,
      event: "harness_exec",
      toolName: "bash",
      decision: "block",
      reason: `${req.purpose}: ${block.reason}`,
      controlsApplied: ["HarnessExec", "KillSwitch"],
    });
    return { ok: false, status: "blocked", output: block.reason };
  }
  audit.record({
    sessionId: req.opId,
    event: "harness_exec",
    toolName: "bash",
    decision: "allow",
    reason: `${req.purpose}: ${req.command}`,
    controlsApplied: ["HarnessExec", "KillSwitch"],
  });
  // Run to the end: the caller reads the exit. Moved to the background after
  // two minutes (shell-handoff.ts), a long install or test run read as failed
  // while it kept running, and its folder could not be removed (2026-12-12).
  const r = await bashTool.execute({ command: req.command, _cwd: req.cwd, timeout: req.timeoutMs, _runToEnd: true }, req.signal);
  // A lookup that found nothing reads as done to the model (shell-found-nothing.ts); a check needs exit 0.
  const status = r.metadata?.found_nothing ? "error" : statusOf(r);
  const exitCode = r.metadata?.exit_code;
  return { ok: status === "ok", status, ...(typeof exitCode === "number" ? { exitCode } : {}), output: r.content ?? "" };
}
