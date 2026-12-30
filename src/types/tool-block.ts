// The block record and the run restriction behind it. Split out of types.ts
// (same as server-events.ts) and re-exported from there so every
// consumer keeps its `../types.js` import.

/**
 * Every gate that can refuse a call, by name. A refusal's `metadata.layer` is
 * one of these (the ToolResult type requires it), so the chat notice, the
 * repeat-failure breaker and the block record read a closed set instead of a
 * free string: when a layer was spelled two ways, the control keyed on one of
 * them silently never rendered (2026-09-18).
 */
export const BLOCK_LAYERS = [
  // The pre-dispatch stages (tool-execution/enforce-policy.ts).
  "session-policy", "security", "rbac", "tool-policy", "threat", "approval",
  // What the run has read and how often it was refused (tool-execution/run-rules.ts).
  "run-rules",
  "tainted-shell", "hook", "circuit-breaker", "rate-limit",
  // The resolve phase and the runner.
  "plan-mode", "question-turn", "protected-files", "autopilot", "sandbox", "heap-guard",
  "side-effect-journal", "stale-read-guard", "learned-protocol-envelope",
  // Outbound gates (tool-execution/egress-gates.ts, browser/page-egress-taint.ts).
  "egress-guard", "egress-aggregate", "data-lineage", "canary",
  // Gates inside a tool.
  "browser-sensitive-page", "browser-human-verification", "browser-held-by-user", "browser-download", "browser-secret-on-screen", "browser-purchase",
  // A personal agent's own browser rules (tools/browser-tools/agent-gates.ts).
  "browser-agent-site", "browser-agent-commit",
  "android-sdk", "ask-user", "input-driver", "antivirus", "operator-only", "job-authority", "app-build",
  "dedup-cache", "plugin",
  /** Only in chats stored before 2026-12-30, when an embedded policy engine
   *  made the run-rules decision; they still draw their notice. */
  "arikernel",
  /** Not a refusal: show_unblock_control re-surfacing a block's control on an
   *  ok result, so the chat renders the same notice. */
  "quarantine-notice",
  /** A refusal from nowhere the engine can name: a producer outside the type
   *  system named no layer and no active plugin owns the tool (an active
   *  plugin's is attributed to it as "plugin"). Never written by the engine. */
  "unknown",
] as const;

export type BlockLayer = (typeof BLOCK_LAYERS)[number];

export function isBlockLayer(value: unknown): value is BlockLayer {
  return typeof value === "string" && (BLOCK_LAYERS as readonly string[]).includes(value);
}

/**
 * A run held to reading after repeated refusals, as the run rules report it
 * (tool-execution/run-rules.ts). It belongs to one run and ends with it.
 */
export interface RunRestriction {
  /** "threshold": this refusal is the one that did it. "restricted": it already
   *  was. "behavioral_rule" and "external" are only in stored chats. */
  trigger: "threshold" | "restricted" | "behavioral_rule" | "external";
  /** The rule a stored refusal names; no rule here has a name today. */
  rule?: string;
  reason: string;
  /** When the run was held to reading. */
  restrictedAt?: string;
  /** Refusals in this run, this one included. */
  deniedActions: number;
  /** Refusals that hold a run to reading. */
  threshold?: number;
  /** Only in stored chats: the path a sequence rule matched. */
  matchedPath?: string;
}

/**
 * Durable, secret-free record of ONE blocked tool call — or of the control a
 * tool re-surfaced for a standing block (layer "quarantine-notice"). Built from
 * the result envelope at the tool-execution seam (tool-message-carry.ts),
 * carried on the tool message and the dispatch result, written to the op's
 * canonical event log (tool_finished.block) and to the tool_result row, and
 * rendered by the chat as the block notice. `notice` states what the UI is
 * expected to show, so a trace can tell a block that offered the user a
 * control from one that did not.
 */
export interface ToolBlockRecord {
  layer: BlockLayer;
  layers?: BlockLayer[];
  /** With layer "plugin": the plugin that refused (its owner id), so the chat
   *  can say which and the repeat-failure breaker groups by it. */
  plugin?: string;
  /** First line of the block reason, capped; never the payload. */
  reason: string;
  /** The next step the model was given (the rendered `Recovery:` line);
   *  always present on a refusal. */
  recovery?: string;
  /** "declassify": the user can lift a session taint; "allow-host": the user
   *  can allow `host` for web access; "allow-local-port": the user can allow
   *  `port` on this machine as a local service; "threat-consent": the user can
   *  approve what the threat monitor withheld (the grant `/approve` gives).
   *  The chat, desktop and phone, renders the control off this. */
  clearable?: "declassify" | "allow-host" | "allow-local-port" | "threat-consent";
  /** The host to allow, with clearable "allow-host"; the host the refused URL
   *  named, with "allow-local-port". */
  host?: string;
  /** The port to allow, with clearable "allow-local-port". */
  port?: string;
  quarantine?: RunRestriction;
  /** Where the block state lives and what ends it. */
  scope?: "operation" | "session-memory";
  /** The inbox item the call is parked in, waiting for the user's yes
   *  (tool-execution/deferred-call.ts). Loop guards read this, not the text. */
  deferredTo?: string;
  notice: "declassify-card" | "allow-host-card" | "allow-local-port-card" | "threat-consent-card" | "kernel-notice" | "none";
}
