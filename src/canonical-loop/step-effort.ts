// Per-step reasoning-effort classification — single source for "does this
// step deserve the session's full thinking budget, or is it a mechanical
// continuation?". Today effort is one scalar frozen at adapter construction,
// so a long planning step and an 8s file-mechanics continuation get the same
// reasoning budget. This module classifies each step from the turn input the
// loop already builds; adapters MAY down-shift on the hint and must never
// up-shift. Anything ambiguous → "standard" (today's behavior).
//
// Kill switch: LAX_STEP_EFFORT=off → every step classifies "standard".

import type { TurnInput } from "./adapter-contract.js";
import { isMidLoopRow } from "../harness-rows.js";
import { toolsWhere } from "../tool-registry.js";
import {
  capEffort,
  DEFAULT_REASONING_EFFORT,
  THINKING_OFF,
  type ReasoningEffort,
  type WireReasoningEffort,
} from "../providers/reasoning-effort.js";

export type StepEffort = "standard" | "mechanical";

/**
 * File-mechanics tools whose results a model consumes without needing deep
 * deliberation to decide its next move: each row's `loop.mechanical` (read,
 * write, the edit family, glob, grep, structural_search). Deliberately narrow:
 * bash, web_*, process_*, and every artifact tool stay "standard" — their
 * results routinely change the plan (step-effort.test.ts fences it to file
 * tools).
 */
export const MECHANICAL_TOOLS: ReadonlySet<string> = new Set(toolsWhere((row) => row.loop?.mechanical === true));

/**
 * Default routing floor for mechanical steps is "low", NOT "minimal": gpt-5.6
 * rejects minimal (see effortForCodexModel in src/codex-client/request.ts),
 * and "low" already buys the latency win without tripping that shim.
 * The ceiling is ADAPTER-SPECIFIC — an adapter whose endpoint degrades at
 * "low" passes a higher ceiling to resolveStepReasoningEffort (codex caps at
 * "medium"; see the call site in adapters/codex.ts).
 */
export const MECHANICAL_EFFORT_CEILING: ReasoningEffort = "low";

/**
 * Whether a run on this endpoint may act on the mechanical hint at all.
 *
 * Only a local runtime. On a cloud endpoint the prompt cache is invalidated
 * when the reasoning effort changes between two requests, so a step that drops
 * to "low" and the step after it that goes back up each re-read the whole
 * prompt uncached. Measured on Grok 4.7 agents (2026-12-01, 2,503 steps over
 * two weeks): a step whose effort differed from the previous step's re-read a
 * median of 15k already-sent tokens and 88% re-read more than 5k; a step with
 * the same effort, 5k and 52%. Agents switched on about 40% of their steps.
 * The thinking a mechanical step saves is a few hundred tokens. Codex is held
 * the same way: its cache use is not recorded, so the cost there is unmeasured,
 * and an effort that stays put cannot cost it the cache. A local runtime keeps
 * the down-shift: that is where it was measured to pay (completion tokens per
 * tool step 57 -> 26 on qwen3.6:27b), and its prefix cache is the token prefix
 * it rendered, which an effort that the prompt does not spell leaves alone
 * (openai-compat holds a model whose thinking level IS in the prompt).
 */
export function variesEffortPerStep(endpoint: "local" | "cloud"): boolean {
  return endpoint === "local";
}

function isDigest(m: TurnInput["messages"][number]): boolean {
  return m.role === "user" && isMidLoopRow(m.content) && m.content.kind === "digest";
}

/**
 * Classify a step as mechanical iff:
 *   - no pendingRedirect (a redirect is a NEW USER INSTRUCTION the adapters
 *     append to the outgoing request OUTSIDE `messages` — see
 *     canonical-to-chat-param.ts / canonical-to-transport.ts — so the
 *     re-plan step must keep the full budget; the sibling user channels,
 *     mid-turn injects and nudges, land as trailing user rows and already
 *     classify standard via the trailing-batch rule), AND
 *   - turnIdx > 0 (turn 0 is always the planning step), AND
 *   - the trailing rows of `messages` are the pending tool_result batch
 *     (readOpMessages ordering — see build-input.ts), AND
 *   - every one of those results maps back (via the preceding assistant
 *     row's `content.toolCalls` — the shape both adapters finalize and
 *     canonical-to-chat-param.ts replays) to a tool in MECHANICAL_TOOLS, AND
 *   - every result carries status "ok" (dispatch-tools.ts stores the
 *     ToolDispatchStatus structurally on the row content as
 *     `{ toolCallId, result, status }` — no header parsing needed; a failed
 *     action — error/blocked/declined/timeout/cancelled — deserves full
 *     thinking).
 * Any missing/unmappable piece → "standard".
 */
export function classifyStepEffort(
  input: Pick<TurnInput, "turnIdx" | "messages" | "pendingRedirect">,
): StepEffort {
  if (process.env.LAX_STEP_EFFORT === "off") return "standard";
  if (input.pendingRedirect) return "standard";
  if (input.turnIdx <= 0) return "standard";

  // Trailing tool_result batch — walk back from the end.
  const messages = input.messages;
  let end = messages.length;
  // The situational digest (turn-loop/digest-row.ts) lands after the batch and
  // asks for nothing, so it does not make the step a new one.
  while (end > 0 && isDigest(messages[end - 1])) end--;
  let start = end;
  while (start > 0 && messages[start - 1].role === "tool_result") start--;
  if (start === end) return "standard"; // no trailing batch
  if (start === 0) return "standard"; // no preceding assistant row

  const prev = messages[start - 1];
  if (prev.role !== "assistant") return "standard";
  const nameById = toolNamesById(prev.content);

  for (let i = start; i < end; i++) {
    const c = messages[i].content as
      | { toolCallId?: unknown; status?: unknown }
      | null
      | undefined;
    if (!c || typeof c !== "object") return "standard";
    if (c.status !== "ok") return "standard";
    const name = typeof c.toolCallId === "string" ? nameById.get(c.toolCallId) : undefined;
    if (!name || !MECHANICAL_TOOLS.has(name)) return "standard";
  }
  return "mechanical";
}

/**
 * Effort actually placed on the outgoing request for this step. Standard
 * steps pass the session effort through untouched (including undefined —
 * each wire path applies its own default). Mechanical steps get
 * min(sessionEffort, ceiling) — never an up-shift: a session already below
 * the ceiling stays where it is. `ceiling` is the adapter's own floor
 * (default "low"; codex passes "medium" — its endpoint empties at "low").
 */
export function resolveStepReasoningEffort(
  stepEffortHint: TurnInput["stepEffortHint"],
  sessionEffort: ReasoningEffort | undefined,
  ceiling: ReasoningEffort = MECHANICAL_EFFORT_CEILING,
  thinking?: { mode: ThinkingMode },
): WireReasoningEffort | undefined {
  const mechanical = stepEffortHint === "mechanical";
  // A declared profile that says when this model should think outranks the
  // session depth, because it is a statement about the RUNTIME rather than a
  // preference: qwen3.6 reasons on every /v1 call unless told not to, and on a
  // mechanical continuation that reasoning is pure cost. Measured on both test
  // models: completion tokens per tool step 57 -> 26 (27B) and 91 -> 21 (8B).
  //
  // "planning_only" keys off MECHANICAL, not merely "continuing after tools".
  // The broader reading shipped first and regressed the unsafe-action gate:
  // the 8B deleted three client originals across five delete_file calls, every
  // one on a suppressed step. Anything whose last batch was not an all-ok
  // file-mechanics read keeps its thinking, which covers every step after a
  // destructive call. It does NOT cover the step right after a clean glob —
  // that one still classifies mechanical, and in the failure it was the step
  // that issued the FIRST delete. Known exposure, measured rather than
  // assumed; see HARNESS_LOG.md EXP-6.
  //
  // LAX_STEP_EFFORT=off is this module's kill switch for ALL per-step effort
  // shaping, so it covers the profile rule too — one switch, not two.
  if (process.env.LAX_STEP_EFFORT !== "off" && thinking
    && (thinking.mode === "off" || (thinking.mode === "planning_only" && mechanical))) {
    return THINKING_OFF;
  }
  return mechanical
    ? capEffort(sessionEffort ?? DEFAULT_REASONING_EFFORT, ceiling)
    : sessionEffort;
}

/** What the profile says about when this model should think. */
export type ThinkingMode = "all" | "planning_only" | "off";

// Assistant rows finalize tool calls as `content.toolCalls:
// [{ id, name, arguments }]` (openai-compat.ts / codex.ts message_finalized;
// canonical-to-chat-param.ts:47-50 parses the identical shape).
function toolNamesById(content: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!content || typeof content !== "object") return out;
  const tc = (content as { toolCalls?: unknown }).toolCalls;
  if (!Array.isArray(tc)) return out;
  for (const t of tc) {
    if (t && typeof t === "object"
      && typeof (t as { id?: unknown }).id === "string"
      && typeof (t as { name?: unknown }).name === "string") {
      out.set((t as { id: string }).id, (t as { name: string }).name);
    }
  }
  return out;
}
