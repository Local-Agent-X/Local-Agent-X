// A step-list advance carried on the call that starts the next step.
//
// update_plan sent on its own costs a model round trip and does nothing else.
// Codex sent one at every step change in every run of a 40-run A/B
// (2026-12-20, docs/proposals/harness-unhobbling-audit.md): about a third of
// its turns, whatever the prompt said. So any tool call may carry
// `"advance_plan": true`. The harness takes the key off the arguments before
// anything reads them (the tool, its gates, the dedup key, the audit), moves
// the session's list on, and puts the new list on that call's result, where
// the chat reads a step list from (`metadata.plan`).
//
// It acts only on what the model said: the key, on a call it made. Nothing
// here guesses where a step starts.
import { advanceStepList, type PlanStep } from "../tools/task-tools.js";
import type { ToolCallContext } from "./context.js";

export const STEP_ADVANCE_ARG = "advance_plan";

/** Take the carried advance off the call's arguments and apply it. Runs once
 *  the arguments are parsed, before any gate reads them. A carried advance on
 *  update_plan itself is dropped: that call says what it wants in its own
 *  arguments. */
export function takeStepAdvance(ctx: ToolCallContext): void {
  const args = ctx.args;
  if (!args || typeof args !== "object" || !(STEP_ADVANCE_ARG in args)) return;
  const carried = args[STEP_ADVANCE_ARG] === true || args[STEP_ADVANCE_ARG] === "true";
  delete args[STEP_ADVANCE_ARG];
  if (!carried || ctx.tc.name === "update_plan") return;
  // The session the task tools key the list by (resolve-tool.ts stamps the same).
  const plan = advanceStepList(ctx.sessionId || "default");
  if (plan.length > 0) ctx.stepPlan = plan;
}

/** Put the advanced list on the call's result so the chat draws it. A result
 *  that already carries a list (a task tool's own) keeps that one. */
export function attachStepPlan(ctx: ToolCallContext): void {
  if (!ctx.stepPlan || !ctx.result) return;
  const metadata = ctx.result.metadata as (Record<string, unknown> & { plan?: PlanStep[] }) | undefined;
  if (metadata?.plan) return;
  // Added in place: a refusal's metadata keeps its required layer and recovery.
  if (metadata) metadata.plan = ctx.stepPlan;
  else ctx.result = { ...ctx.result, metadata: { plan: ctx.stepPlan } } as typeof ctx.result;
}
