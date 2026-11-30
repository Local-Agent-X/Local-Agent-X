/**
 * Hook System Types — event definitions and configuration interfaces.
 *
 * Hooks let users attach automated actions to agent tool events:
 * - command: run a shell command (e.g., "npm test" after write)
 * - http: POST to a localhost webhook URL
 */

// ── Hook Events ──
//
// Every event a hook can attach to is a row of HOOK_EVENTS, and an event
// exists only while exactly one place in src fires it: hook-events.test.ts
// scans for getHookEngine().fire / fireDetached and holds the table to the
// fire sites in both directions. hooks.json is validated against this table
// (hook-config.ts), so an event name the engine never fires is refused at
// load instead of sitting in the config doing nothing.

/** `policy`: the engine waits for the hook and its answer decides whether the
 *  tool call runs. `observer`: told after the fact; its answer is ignored. */
export type HookEventKind = "policy" | "observer";

/** What a hook that times out, cannot be reached, or throws does to the event.
 *  `open`: the event proceeds as if the hook had said continue. (A command
 *  hook's non-zero exit, or an http hook's non-2xx status, on a policy event is
 *  not a failure: it is the hook's way of saying block.) */
export type HookFailMode = "open";

export interface HookEventSpec {
  kind: HookEventKind;
  failMode: HookFailMode;
  /** Whether a hook's `{"rewriteArgs": {...}}` directive is honored. */
  canRewrite: boolean;
  /** The non-empty fields each transport carries for this event: the `HOOK_*`
   *  env vars a command hook can read (every var is set; the rest are empty),
   *  and the keys of an http hook's POST body. */
  payload: { command: readonly string[]; http: readonly string[] };
  /** The one module that fires this event. */
  fireSite: string;
}

export const HOOK_EVENTS = {
  /** Before a tool executes — can block it or rewrite its args. */
  PreToolUse: {
    kind: "policy",
    // Today a PreToolUse hook that times out, is unreachable or throws lets the
    // call through. Whether it should fail closed instead is pending the
    // owner's decision; this row records the current behavior, not a choice.
    failMode: "open",
    canRewrite: true,
    payload: {
      command: ["HOOK_EVENT", "HOOK_TOOL_NAME", "HOOK_TOOL_ARGS", "HOOK_SESSION_ID"],
      http: ["event", "toolName", "sessionId", "timestamp"],
    },
    fireSite: "src/tool-execution/enforce-policy.ts",
  },
  /** After a tool succeeds (runs after threat engine + budgeting). */
  PostToolUse: {
    kind: "observer",
    failMode: "open",
    canRewrite: false,
    payload: {
      command: ["HOOK_EVENT", "HOOK_TOOL_NAME", "HOOK_TOOL_ARGS", "HOOK_TOOL_RESULT", "HOOK_SESSION_ID"],
      http: ["event", "toolName", "sessionId", "timestamp", "toolResult"],
    },
    fireSite: "src/tool-execution/audit-tool-call.ts",
  },
  /** After a tool fails. */
  PostToolUseFailure: {
    kind: "observer",
    failMode: "open",
    canRewrite: false,
    payload: {
      command: ["HOOK_EVENT", "HOOK_TOOL_NAME", "HOOK_TOOL_ARGS", "HOOK_TOOL_ERROR", "HOOK_SESSION_ID"],
      http: ["event", "toolName", "sessionId", "timestamp", "toolError"],
    },
    fireSite: "src/tool-execution/audit-tool-call.ts",
  },
  /** When an op reaches a terminal state (fire-and-forget). */
  Stop: {
    kind: "observer",
    failMode: "open",
    canRewrite: false,
    payload: {
      command: ["HOOK_EVENT", "HOOK_SESSION_ID", "HOOK_OP_ID", "HOOK_OP_STATUS"],
      http: ["event", "sessionId", "timestamp", "opId", "opStatus"],
    },
    fireSite: "src/canonical-loop/state-machine.ts",
  },
} as const satisfies Record<string, HookEventSpec>;

export type HookEvent = keyof typeof HOOK_EVENTS;

export function isHookEvent(name: string): name is HookEvent {
  return Object.prototype.hasOwnProperty.call(HOOK_EVENTS, name);
}

// ── Hook Definition ──

export interface HookDefinition {
  /** Which event triggers this hook */
  event: HookEvent;
  /** Optional name for logging */
  name?: string;
  /** Hook type: command (shell) or http (localhost webhook) */
  type: "command" | "http";
  /** For command hooks: the shell command to run. Access context via env vars: $HOOK_TOOL_NAME, $HOOK_TOOL_RESULT, $HOOK_EVENT */
  command?: string;
  /** For http hooks: localhost URL to POST to (external URLs are blocked) */
  url?: string;
  /** Optional tool name filter — only fire for this tool (e.g., "write", "bash") */
  toolFilter?: string;
  /** Timeout in seconds (default: 30). 0 means no timeout for a command hook. */
  timeout?: number;
  /** If true, hook runs detached (fire-and-forget, never blocks) */
  async?: boolean;
}

// ── Hook Result ──

export interface HookResult {
  /** Should execution continue? (false = block the tool call, PreToolUse only) */
  continue: boolean;
  /** Reason for blocking (shown to user/agent) */
  reason?: string;
  /** Output from the hook (log, command stdout, etc.) */
  output?: string;
  /** How long the hook took (ms) */
  durationMs?: number;
  /**
   * Replacement tool args (PreToolUse only) — a sync hook may emit a JSON
   * directive `{"rewriteArgs": {...}}` on stdout / in its response body to
   * modify the call instead of only vetoing it. The dispatcher re-runs the
   * full security + validation gate chain on the rewritten args before they
   * execute (see enforce-policy.ts), so a rewrite can never skip a screen the
   * original args passed.
   */
  rewriteArgs?: Record<string, unknown>;
  /** The hook ran past its timeout and was cut off; on an observer event the
   *  engine then skips it for a while (hook-engine.ts) so a hung script cannot
   *  pile up. */
  timedOut?: boolean;
}

// ── Hook Event Context (passed to hook execution) ──

export interface HookEventContext {
  event: HookEvent;
  toolName?: string;
  toolArgs?: Record<string, unknown>;
  toolResult?: string;
  toolError?: string;
  sessionId?: string;
  /** Execution context — "local" | "api" | "delegated" | "cron". Passed to security evaluation. */
  callContext?: string;
  /** Stop event only: the op that reached a terminal state. */
  opId?: string;
  /** Stop event only: the terminal status ("succeeded" | "failed" | ...). */
  opStatus?: string;
}
