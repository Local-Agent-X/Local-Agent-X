/**
 * Repeat-failure breaker — the same tool failing with the same error over
 * and over is the clearest stuck signal there is, and none of the other
 * guards caught it:
 *
 *   - exact-repeat (loop-detection) needs IDENTICAL args; a flailing model
 *     varies its payload while the error stays the same.
 *   - dead-end counts EMPTY results, not failures, and on interactive lanes
 *     loop-detection only nudges, ending the turn only after six ignored
 *     nudges. Both run on every lane; neither keys on the error. The 2026-06-10
 *     runaway was an interactive chat turn: 19 consecutive presentation_edit
 *     errors against a file the model had just deleted, every ~2.5s until the
 *     turn died.
 *
 * Runs on ALL lanes (no `when`) because a failure spiral is equally wrong in
 * chat and voice — and the nudge/abort text is phrased for any audience.
 * Keys on the dispatcher's real resultStatus, not error-shaped text.
 */
import { hasCapability } from "../../tool-registry.js";
import { withoutResultHeader } from "../../tools/result-helpers.js";
import { getActivePluginToolMetadata } from "../../plugin-system/tool-metadata.js";
import { isWorkerOp, type CanonicalMiddleware, type CanonicalToolResultView } from "./types.js";
import { getMiddlewareState } from "./state.js";
import { isDispatchFailure } from "../types.js";

/**
 * The reason ALL THREE of this breaker's directives carry — the nudge at 3 and
 * the suspend/abort at 5. It is consequence-bearing beyond the nudge ledger:
 * worker.ts reads it off `middlewareDirective.reason` to decide whether the
 * op's suspension is `blocked` (this breaker: the tool is genuinely wedged) or
 * the default `stalled`. That comparison used to be a hand-copied literal on
 * the worker side; renaming either half silently degraded `blocked` → `stalled`
 * with nothing red. This module owns the value; worker.ts imports it.
 */
export const REPEAT_FAILURE_REASON = "repeat-failure";

const NUDGE_AT = 3;
const ABORT_AT = 5;

interface RepeatFailureState {
  sig: string;
  family: string;
  count: number;
}

function createState(): RepeatFailureState {
  return { sig: "", family: "", count: 0 };
}

/** The family a result counts against: every shell-backed tool is one, a
 *  plugin's tools are one (named by the refusal's block record, or by the
 *  plugin that owns the tool when the record carries none), every other tool
 *  is its own. */
function toolFamily(tr: Pick<CanonicalToolResultView, "toolName" | "block">): string {
  if (tr.block?.layer === "plugin" && tr.block.plugin) return `plugin:${tr.block.plugin}`;
  const owner = getActivePluginToolMetadata(tr.toolName)?.ownerId;
  if (owner) return `plugin:${owner}`;
  return hasCapability(tr.toolName, "shell") ? "shell" : tr.toolName;
}

/** Tool name + normalized head of the error text. Args are deliberately NOT
 *  part of the signature — varying the payload against the same broken
 *  precondition is still the same failure. A shell call an unattended run
 *  could not run — parked in the user's inbox (`block.deferredTo`) or refused
 *  by the sandbox gate — is one failure whatever the command or the gate's
 *  wording: read off the block record, never the refusal sentence. A command
 *  that exited keys on its exit code from the carry and the body below the
 *  header: the header prints `duration_ms`, which differs on every run, so
 *  five identical `exit_code=1` failures never matched while it was in. */
function failureSig(tr: CanonicalToolResultView): string {
  const family = toolFamily(tr);
  if (family === "shell" && (tr.block?.deferredTo !== undefined || tr.block?.layer === "sandbox")) {
    return "shell::unattended-sandbox";
  }
  const exitCode = tr.metadata?.exit_code;
  const text = typeof exitCode === "number" ? withoutResultHeader(tr.content) : tr.content;
  const head = text.replace(/\s+/g, " ").trim().slice(0, 200);
  return typeof exitCode === "number" ? `${family}::exit_code=${exitCode}::${head}` : `${family}::${head}`;
}

export const repeatFailureMiddleware: CanonicalMiddleware = {
  name: "repeat-failure",

  afterToolExecution(ctx) {
    const state = getMiddlewareState<RepeatFailureState>(ctx.op.id, "repeat-failure", createState);
    for (const tr of ctx.toolResults) {
      if (!isDispatchFailure(tr.status)) {
        // Only success in the same tool family proves the agent escaped the
        // failure. Unrelated reads must not hide a shell loop.
        if (toolFamily(tr) === state.family && (tr.status === "ok" || tr.status === "cancelled")) {
          state.sig = "";
          state.family = "";
          state.count = 0;
        }
        continue;
      }
      const sig = failureSig(tr);
      if (sig === state.sig) state.count++;
      else { state.sig = sig; state.family = toolFamily(tr); state.count = 1; }

      if (state.count >= ABORT_AT) {
        const message =
          `\n\n${isWorkerOp(ctx) ? "Suspended" : "Stopped"}: ${state.family} remained blocked after ${state.count} attempts. ` +
          `Last error: ${tr.content.slice(0, 200)}`;
        ctx.onEvent?.({ type: "stream", delta: message });
        state.sig = "";
        state.family = "";
        state.count = 0;
        return isWorkerOp(ctx)
          ? { kind: "suspend", reason: REPEAT_FAILURE_REASON, message }
          : { kind: "abort", reason: REPEAT_FAILURE_REASON, message };
      }
      if (state.count === NUDGE_AT) {
        return {
          kind: "nudge",
          next: "either",
          reason: REPEAT_FAILURE_REASON,
          message:
            `${state.family} has hit the same unresolved failure ${NUDGE_AT} times:\n` +
            `${tr.content.slice(0, 300)}\n\n` +
            "Repeating this call will not change the outcome. Fix the underlying cause first " +
            "(if the file no longer exists, create it with the appropriate create tool), switch " +
            "to a different tool, or tell the user exactly what is blocking you.",
        };
      }
    }
    return { kind: "continue" };
  },
};
