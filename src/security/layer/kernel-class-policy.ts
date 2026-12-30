import type { SecurityDecision } from "../../types.js";
import { USER_HINTS } from "../../types.js";
import type { FileAccessMode, InlineEvalPolicy, ToolCallContext } from "./types.js";
import { evaluateFileAccess } from "./file-access.js";
import { resolvePath as resolveSqlDbPath } from "../../tools/sql-tools.js";
import { evaluateWebFetch, type EgressMode } from "./network-policy.js";
import { evaluateShellCommandAndPaths } from "./shell-path-guard.js";
import { commandedShellFor } from "./commanded-shell-turn.js";
import { getSandboxStatus } from "../../sandbox/index.js";
import type { KernelClass } from "../../tool-registry.js";

/** The command and cwd a tracked process session was started with. */
export interface TrackedShellSession { command: string; cwd?: string }

// The process session registry lives in the spawner (tools/process-session.ts),
// which this layer must not import: the sandbox imports the security layer,
// and the spawner imports the sandbox, so the import would close a cycle. The
// spawner registers its lookup at load instead; until it does, a restart that
// names no command has nothing to vet and is refused.
let trackedShellSession: (sessionId: string) => TrackedShellSession | undefined = () => undefined;

export function registerTrackedShellSessions(lookup: (sessionId: string) => TrackedShellSession | undefined): void {
  trackedShellSession = lookup;
}

export interface KernelClassPolicyCtx {
  egressAllowlist: ReadonlySet<string>;
  egressAllowlistConfigured: boolean;
  egressMode: EgressMode;
  selfPort: string;
  localServicePorts: ReadonlySet<string>;
  /** Exact host:port identities of operator manual-add runtime entries. */
  manualHostPorts: ReadonlySet<string>;
  workspace: string;
  fileAccessMode: FileAccessMode;
  inlineEvalPolicy: InlineEvalPolicy;
  isInAllowedPaths: (realPath: string, sessionId?: string) => boolean;
}

/**
 * The command and working directory a shell-class call will run. A restart
 * reuses the tracked session's command and cwd when the call omits them, so
 * those are what get vetted — under the policy in force now, not the one at the
 * original start. Nothing to vet is a block, not the no-command pass-through.
 */
function shellCallTarget(toolName: string, args: Record<string, unknown>): { command: string; cwd: string } | SecurityDecision {
  let command = typeof args.command === "string" ? args.command : "";
  let cwd = typeof args.cwd === "string" ? args.cwd : "";
  if (toolName !== "process_restart") return { command, cwd };
  const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
  const tracked = sessionId ? trackedShellSession(sessionId) : undefined;
  if (tracked) {
    command ||= tracked.command;
    cwd ||= tracked.cwd ?? "";
  }
  if (command) return { command, cwd };
  return {
    allowed: false,
    reason: sessionId
      ? `Blocked: process_restart has no command to vet — "${sessionId}" is not a tracked session`
      : "Blocked: process_restart has no command to vet — pass command, or the session_id of a tracked session",
    userHint: USER_HINTS.commandShell,
  };
}

/**
 * Class-based dispatch for tools that aren't routed by their explicit
 * named case above. Replaces the old default-allow branch with a
 * kernel-class lookup against src/tool-registry.ts. New tools that
 * register with a known class get the right gate automatically.
 *
 * Unknown tools (not in TOOLS) fall through to a deny case unless they
 * carry an mcpServer signal — MCP-sourced tools are gated by binary-
 * integrity check at connect time + approval flow at call time, and
 * SecurityLayer participates by allowing-and-logging.
 */
export function evaluateByKernelClass(
  toolName: string,
  kernelClass: KernelClass | undefined,
  args: Record<string, unknown>,
  ctx: ToolCallContext,
  policy: KernelClassPolicyCtx,
): SecurityDecision {
  if (kernelClass === undefined) {
    if (ctx.mcpServer) {
      return {
        allowed: true,
        reason: `MCP-sourced tool from "${ctx.mcpServer}" — gated by integrity check and approval flow`,
      };
    }
    return {
      allowed: false,
      reason: `Blocked: tool "${toolName}" not in registry — register in src/tool-registry.ts`,
      userHint: USER_HINTS.runRules,
    };
  }

  switch (kernelClass) {
    case "internal":
      // No raw I/O sink — gated upstream by kernel + tool-policy.
      return { allowed: true, reason: "Internal-class tool — gated by kernel/policy layers" };

    case "http":
      // No URL arg means the call's destination is hardcoded inside
      // the tool itself (e.g. email_send → Gmail API). SecurityLayer
      // cannot SSRF-check what it can't see — pass through; the
      // tool's own implementation owns the actual HTTP call.
      if (typeof args.url === "string" && args.url.length > 0) {
        return evaluateWebFetch(
          policy.egressAllowlist,
          policy.egressAllowlistConfigured,
          policy.selfPort,
          args.url,
          policy.egressMode,
          policy.localServicePorts,
          policy.manualHostPorts,
        );
      }
      return {
        allowed: true,
        reason: `${toolName}: http-class tool with no URL arg — destination is internal`,
      };

    case "shell": {
      // Non-bash shell tools (process_start, app_serve_*, etc.) spawn the same
      // subprocess bash does, so route them through the SAME two-step gate bash
      // gets — command vetting AND file-access confinement — instead of an
      // unconditional allow or a command-only scan. Tools with no command to
      // inspect (process_status/kill/list operate on a session_id, not a
      // command) fall through to the kernel/tool-impl gate as before.
      //
      // C3-3: process_start previously got evaluateShellCommand ONLY, skipping
      // the bash file-access confinement, so it could `cat ~/.ssh/id_rsa` in a
      // mode where bash could not. evaluateShellCommandAndPaths closes that —
      // it runs evaluateShellPaths with the SAME workspace / fileAccessMode /
      // isInAllowedPaths / sessionId the bash path uses.
      const target = shellCallTarget(toolName, args);
      if ("allowed" in target) return target;
      const { command, cwd } = target;
      // The spawn's working directory is a path the command opens, so it is
      // confined like every other path the command names.
      if (cwd) {
        const decision = evaluateFileAccess(
          policy.workspace,
          policy.fileAccessMode,
          (rp, sid) => policy.isInAllowedPaths(rp, sid),
          "read",
          cwd,
          ctx.sessionId,
        );
        if (!decision.allowed) {
          return {
            allowed: false,
            reason: `Blocked: cwd "${cwd}" is outside the ${policy.fileAccessMode} file-access boundary. ${decision.reason}`,
            userHint: USER_HINTS.fileSystem,
          };
        }
      }
      if (command) {
        return evaluateShellCommandAndPaths(command, {
          workspace: policy.workspace,
          fileAccessMode: policy.fileAccessMode,
          inlineEvalPolicy: policy.inlineEvalPolicy,
          // Same effective-confinement signal the bash path passes: the built-in
          // tools that reach here with a command (process_start/_restart,
          // app_serve_*) spawn through startSession → wrapSpawnForSandbox (and
          // process_start refuses docker outright), so .confined — fallback-
          // aware — describes the cage this spawn will actually run in.
          sandboxConfined: getSandboxStatus().confined,
          allowedPathCheck: (rp, sid) => policy.isInAllowedPaths(rp, sid),
          sessionId: ctx.sessionId,
          commanded: commandedShellFor(ctx),
        });
      }
      return {
        allowed: true,
        reason: `${toolName}: shell-class tool with no command arg — gated by kernel and tool implementation`,
      };
    }

    case "file":
      // Every file-class tool opens a caller-supplied path, so it MUST declare
      // its path arg(s) in TOOL_PATH_ARGS — SecurityLayer.evaluate() then gates
      // them through evaluateFileAccess BEFORE class dispatch, and the call
      // never reaches here. Arriving here means a file-class tool shipped
      // without a pathArgs declaration: that is exactly the confinement bypass
      // this refactor closed, so fail closed rather than rubber-stamp it.
      return {
        allowed: false,
        reason: `Blocked: file-class tool "${toolName}" has no declared path arg — add pathArgs in src/tool-policy/tool-policies.data.ts so its file access is confined.`,
        userHint: USER_HINTS.fileSystem,
      };

    case "database": {
      // sql_* open a CALLER-SUPPLIED path (args.database) directly — not a
      // confined managed store (unlike ari_database/ari_sqlite,
      // whose store path is internal). Gate it through the read/write file-
      // access policy. Mutations gate as a write; else read. Normalize with
      // the EXACT helper the tool opens with (resolveSqlDbPath): evaluate-
      // FileAccess only does resolve(), so a divergent ~ expansion would let
      // the validated path differ from the opened path and bypass it (TOCTOU).
      const rawDb = typeof args.database === "string" ? args.database : "";
      if (rawDb) {
        const action = toolName === "sql_query" && args.readonly === false ? "write" : "read";
        return evaluateFileAccess(
          policy.workspace,
          policy.fileAccessMode,
          (rp, sid) => policy.isInAllowedPaths(rp, sid),
          action,
          resolveSqlDbPath(rawDb, ctx.sessionId),
          ctx.sessionId,
        );
      }
      // No caller path → internal managed store (ari_*). Gated by kernel.
      return {
        allowed: true,
        reason: `${toolName}: managed-store database tool — gated by kernel`,
      };
    }

    case "retrieval":
      // memory_search / search_past_sessions — internal-like.
      return {
        allowed: true,
        reason: `${toolName}: retrieval-class tool — gated by kernel and tool implementation`,
      };

    case "secret-vault":
      // browser_capture_to_secret / browser_fill_from_secret /
      // clipboard_write_from_secret. High-risk but the gate that
      // matters is the secret-vault-action gate inside the Ari
      // kernel (ARI_ACTION_MAP).
      return {
        allowed: true,
        reason: `${toolName}: secret-vault-class tool — gated by Ari`,
      };
  }

  // KernelClass union exhausted; unreachable but fail-closed.
  return {
    allowed: false,
    reason: `Blocked: tool "${toolName}" has unrecognized kernel class "${String(kernelClass)}"`,
    userHint: USER_HINTS.runRules,
  };
}
