// Tool lookup + argument validation phases (split from enforce-policy.ts).
// Owns the structured correctives a weak model needs to self-correct in one
// turn: the exact available tool names for a hallucinated tool, the specific
// failing field for malformed args.

import { logRetry } from "../retry-telemetry.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { withoutEvidence, withoutUnusableEvidence } from "../memory/evidence-args.js";
import type { PhaseOutcome, ToolCallContext } from "./context.js";
import { terminate, CONTINUE, BLOCK } from "./context.js";
import { withoutInternalArgs } from "./internal-args.js";

// Cap on how many tool names a corrective lists inline. The op's surface is
// already tier-capped upstream (shrinkToolsForTier), so weak models naturally
// get a short list and strong models a longer one; this only guards the extreme.
const AVAILABLE_TOOLS_CAP = 50;

/**
 * Structured corrective for a hallucinated / mistyped tool name. A bare
 * "Unknown tool: X" leaves a weak model guessing — listing the exact names it
 * CAN call lets it self-correct in one turn instead of re-hallucinating. The
 * available set is the op's own (already-tier-capped) surface, so the message
 * self-scales to the model's tier. Pure + exported for unit testing.
 */
export function formatUnknownToolCorrection(toolName: string, available: string[], owner?: ActionOwner | null): string {
  const names = [...available].sort();
  const head = `Unknown tool "${toolName}" — not one of your available tools. `;
  // The precise answer leads. A model that called an action by name needs one
  // correction, not a list of 40 names to re-choose from.
  const hint = owner ? `"${toolName}" is a value of ${owner.tool}'s "${owner.param}" argument — call ${owner.tool} with ${owner.param}="${toolName}". ` : "";
  const tail = "If you need a capability that isn't listed, call tool_search to load it.";
  if (names.length === 0) return head + hint + tail;
  const list = names.length <= AVAILABLE_TOOLS_CAP
    ? names.join(", ")
    : names.slice(0, AVAILABLE_TOOLS_CAP).join(", ") + `, …(+${names.length - AVAILABLE_TOOLS_CAP} more)`;
  return head + hint + `Use one of these exact names: ${list}. ` + tail;
}

export interface ActionOwner { tool: string; param: string }

/**
 * A hallucinated name that is really an ACTION of a tool the op can call.
 * Multi-action tools publish their actions as an enum in their own parameter
 * schema (browser lists 29 under "action"), so this reads what the tool already
 * declares rather than carrying a table that drifts — it works for any tool
 * with an enum-valued argument, and `switch_tab` is nothing special to it.
 *
 * Scoped to the op's OWN surface for the same reason the name list is: telling
 * a tier-capped op that `browser` owns an action would disclose a capability
 * deliberately withheld from it.
 */
export function findActionOwner(unknownName: string, available: Iterable<ToolDefinition>): ActionOwner | null {
  for (const tool of available) {
    const props = (tool.parameters as { properties?: Record<string, { enum?: unknown[] }> } | undefined)?.properties;
    if (!props) continue;
    for (const [param, schema] of Object.entries(props)) {
      if (Array.isArray(schema?.enum) && schema.enum.includes(unknownName)) return { tool: tool.name, param };
    }
  }
  return null;
}

export function lookupTool(ctx: ToolCallContext): PhaseOutcome {
  const tool = ctx.toolMap.get(ctx.tc.name);
  if (!tool) {
    ctx.allowed = false;
    ctx.result = {
      content: formatUnknownToolCorrection(ctx.tc.name, [...ctx.toolMap.keys()], findActionOwner(ctx.tc.name, ctx.toolMap.values())),
      isError: true,
      status: "error",
      metadata: { recovery: "Tool name typo or hallucinated name. Use one of the listed tool names exactly, or tool_search to load a capability that isn't listed." },
    };
    return BLOCK;
  }
  ctx.tool = tool;
  return CONTINUE;
}

/**
 * What a failed call should have sent: the fields it sent that the tool does
 * not take, and the tool's fields — required ones with their description. A
 * bare `missing required field "content"` left qwen3.6:27b to guess again:
 * update_fact's first call failed in 9 of 9 corrections over four batches
 * (old_content/new_content, old_string/new_string, old_fact/new_fact), costing
 * a full round each (~20 s), 2026-10-13. Unknown fields alone never fail a call.
 */
export function expectedArgsHint(
  args: Record<string, unknown>,
  schema: { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | undefined,
): string {
  if (!schema?.properties) return "";
  const props = schema.properties;
  const unknown = Object.keys(withoutInternalArgs(args)).filter((k) => !(k in props));
  const required = new Set(schema.required ?? []);
  const fields = Object.keys(props).map((k) => {
    if (!required.has(k)) return k;
    const d = props[k].description;
    return `${k} (required${d ? `: ${d.length > 90 ? `${d.slice(0, 90)}…` : d}` : ""})`;
  });
  return (unknown.length ? `This tool does not take ${unknown.map((k) => `"${k}"`).join(", ")}. ` : "")
    + `It takes: ${fields.join("; ")}. `;
}

/**
 * Collect per-field schema violations (required[], top-level type, enum) for a
 * tool call's args. Pure + exported so the structured-corrective contract — the
 * specific failing field, not a bare "invalid arguments" — is unit-testable.
 */
export function collectArgViolations(
  args: Record<string, unknown>,
  schema: { properties?: Record<string, { type?: string; enum?: unknown[] }>; required?: string[] } | undefined,
): string[] {
  const errs: string[] = [];
  if (!schema?.properties) return errs;
  for (const req of schema.required || []) {
    if (!(req in args)) errs.push(`missing required field "${req}"`);
  }
  for (const [key, propSchema] of Object.entries(schema.properties)) {
    if (!(key in args)) continue;
    const val = args[key];
    if (propSchema.type === "string" && typeof val !== "string") errs.push(`"${key}" must be a string (got ${typeof val})`);
    else if (propSchema.type === "number" && typeof val !== "number") errs.push(`"${key}" must be a number (got ${typeof val})`);
    else if (propSchema.type === "boolean" && typeof val !== "boolean") errs.push(`"${key}" must be a boolean (got ${typeof val})`);
    else if (propSchema.type === "array" && !Array.isArray(val)) errs.push(`"${key}" must be an array (got ${typeof val})`);
    if (propSchema.enum && !propSchema.enum.includes(val)) errs.push(`"${key}" must be one of [${propSchema.enum.map(v => JSON.stringify(v)).join(", ")}] (got ${JSON.stringify(val)})`);
  }
  return errs;
}

// Weak models emit malformed args. Lightweight required[] + type checks on
// top-level fields; safe scalar coercion ("5" → 5) before validation. The
// repaired args are the ones the tool runs with, so the policy phase runs this
// before any of its gates (enforce-policy.ts): a gate must judge exactly those.
export async function validateArgs(ctx: ToolCallContext): Promise<PhaseOutcome> {
  const { tc, tool, sessionId } = ctx;
  if (!tool) return CONTINUE;
  const schema = tool.parameters as { type?: string; properties?: Record<string, { type?: string; enum?: unknown[] }>; required?: string[] } | undefined;

  if (schema && typeof ctx.args === "object" && ctx.args && !("_raw" in ctx.args)) {
    try {
      const { coerceArgs, repairMarkerKeys } = await import("./arg-repair.js");
      // Template markers in the KEY first: the value is already right, so the
      // type coercion below then sees a normal argument object.
      const keys = repairMarkerKeys(ctx.args as Record<string, unknown>, schema);
      if (keys.fixes.length > 0) {
        ctx.args = keys.coerced;
        logRetry({ kind: "tool-arg-invalid", sessionId, tool: tc.name, detail: { phase: "marker-key", fixes: keys.fixes } });
      }
      // Before coercion, which would make text of a number given as a quote.
      ctx.args = withoutUnusableEvidence(tc.name, ctx.args as Record<string, unknown>);
      const coerce = coerceArgs(ctx.args as Record<string, unknown>, schema);
      if (coerce.fixes.length > 0) {
        ctx.args = coerce.coerced;
        logRetry({ kind: "tool-arg-invalid", sessionId, tool: tc.name, detail: { phase: "coerce", fixes: coerce.fixes } });
      }
    } catch {}
  }

  // What a save rests on never refuses it (memory/evidence-args.ts).
  const errs = collectArgViolations(withoutEvidence(tc.name, ctx.args as Record<string, unknown>), schema);
  if (errs.length === 0) return CONTINUE;

  const result: ToolResult = {
    content: `Invalid arguments for ${tc.name}: ${errs.join("; ")}. ${expectedArgsHint(ctx.args as Record<string, unknown>, schema)}Fix and retry.`,
    isError: true,
    status: "error",
    metadata: { recovery: "Schema validation failed — fix the listed fields and retry. This is NOT a policy denial; the tool itself is available." },
  };
  return terminate(ctx, { rendered: "model", result, allowed: false });
}
