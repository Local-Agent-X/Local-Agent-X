/**
 * The signed audit trail's record of every tool call: which tool, with what
 * arguments (shortened, secrets removed), and how it ended.
 *
 * Written by the dispatcher once per call, whichever way the call left the
 * pipeline (execute-tool.ts). It used to be written by the threat engine, so a
 * call was on record only when its run had an engine and it reached the audit
 * phase: most spawned and scheduled agents have no engine, and a call a gate
 * ended never got that far. Of about 59,000 calls in December 2026 the trail
 * held 16,000.
 *
 * What the engine finds in a result (a leak, a tripped canary) stays its own
 * event; this is the call itself.
 */
import { getLaxDir } from "../lax-data-dir.js";
import { redactFields } from "../ops/redactor.js";
import { getSharedAuditTrail } from "../threat/audit-trail.js";
import type { ThreatAuditEntry } from "../threat/audit-crypto.js";
import { statusOf } from "../tools/result-helpers.js";
import type { ToolCallContext } from "./context.js";
import { withoutInternalArgs } from "./internal-args.js";
import { blockRecordOf, scrubMetadata } from "./tool-message-carry.js";

/** A longer value is cut to this, with its full length beside it. */
const VALUE_MAX = 120;
/** The whole summary, however many arguments the call has. */
const SUMMARY_MAX = 600;

function shortened(value: unknown): unknown {
  if (typeof value === "string") return value.length > VALUE_MAX ? `${value.slice(0, VALUE_MAX)}… (${value.length} chars)` : value;
  if (Array.isArray(value)) return value.map(shortened);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shortened(v)]));
  return value;
}

/** A call's arguments for the record. Secrets go before anything is cut: half a
 *  key no longer looks like one. */
export function argsForRecord(args: Record<string, unknown>): string {
  try {
    const text = JSON.stringify(shortened(redactFields(scrubMetadata(withoutInternalArgs(args)))));
    return text.length > SUMMARY_MAX ? `${text.slice(0, SUMMARY_MAX)}… (${text.length} chars)` : text;
  } catch { return "(arguments could not be read)"; }
}

/** The arguments as the model wrote them, for a call that ended before the
 *  pipeline parsed them (an exact repeat of an earlier one). */
function argsOf(ctx: ToolCallContext): Record<string, unknown> {
  if (Object.keys(ctx.args).length > 0) return ctx.args;
  try {
    const parsed: unknown = JSON.parse(ctx.tc.arguments || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch { return {}; }
}

/** How the call ended: refused, run, or answered without running. */
function outcomeOf(ctx: ToolCallContext): Pick<ThreatAuditEntry, "event" | "decision" | "reason"> {
  const { result } = ctx;
  const ran = ctx.startedAt !== undefined && !ctx.resultReused;
  if (!ctx.allowed || (result && statusOf(result) === "blocked" && !ran)) {
    const block = result && blockRecordOf(result);
    const reason = block ? `Blocked by ${block.layers?.join(", ") ?? block.layer}: ${block.reason}` : "Did not run";
    return { event: "tool_blocked", decision: "block", reason };
  }
  if (!ran) return { event: "tool_not_run", decision: "allow", reason: `Answered without running${ctx.resultReused ? ` (${ctx.resultReused})` : ""}` };
  const status = result ? statusOf(result) : "error";
  return { event: "tool_executed", decision: "allow", reason: status === "ok" ? "Executed successfully" : `Executed, ended ${status}` };
}

export function recordCall(ctx: ToolCallContext): void {
  try {
    const { reason, ...outcome } = outcomeOf(ctx);
    const read = ctx.threatReading;
    getSharedAuditTrail(getLaxDir()).record({
      sessionId: ctx.sessionId || "default",
      toolName: ctx.tc.name,
      ...outcome,
      reason: `${reason} ${argsForRecord(argsOf(ctx))}`,
      ...(ctx.callerRole ? { role: ctx.callerRole } : {}),
      ...(read ? { threatScore: read.threatScore, threatLevel: read.threatLevel } : {}),
      ...(read?.dataLabels?.length ? { dataLabels: read.dataLabels } : {}),
    });
  } catch { /* a call's outcome stands even when the audit folder refuses it */ }
}
