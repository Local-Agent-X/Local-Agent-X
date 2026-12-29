/**
 * op_submit — sugar wrapper for op_submit_async + immediate op_wait. Convenient
 * for short ops where blocking the user is acceptable; prefer op_submit_async
 * for anything heavier.
 */

import type { ToolDefinition } from "../../types.js";
import { sessionIdOf } from "../../tool-execution/internal-args.js";
import { waitUnlessSentNow } from "../../tool-execution/cut-short.js";
import {
  awaitCanonicalOp,
  canonicalLoopEntry,
} from "../../canonical-loop/index.js";
import { trackOpForSession } from "../session-bridge.js";
import {
  buildOpFromArgs,
  configureDelegatedRuntime,
  delegatedOwnerSessionId,
  submitParameters,
} from "./shared.js";
import { WorkRootRefused } from "./work-root.js";
import { asyncSessionStarted } from "../../tools/result-helpers.js";
import { formatAwaitedOpResult } from "./op-result-summary.js";

export const opSubmitTool: ToolDefinition = {
  name: "op_submit",
  description:
    "Convenience: submit an op AND wait for the result, in one call. Equivalent to op_submit_async + op_wait. ONLY use this for short ops (<10s) where blocking the user is acceptable. For anything heavier — builds, refactors, multi-file research — call op_submit_async instead so you can respond to the user immediately and surface the result via the auto-notification when it's ready. ALWAYS pass `lane` explicitly: `lane:'interactive'` for pure reasoning / Q&A / summarization / research synthesis / status checks / planning / reviewing / explaining / non-mutating analysis, `lane:'build'` for code edits / app builds / file writes / refactors / shell or test work / OAuth + account / integration setup, `lane:'background'` for scheduled or low-priority recurring jobs. CONTEXT-RELAY RULE: workers do NOT see the chat thread; copy any prior conversation context the worker needs into `task` / `scope_hint` / `context_files`. OAUTH / ACCOUNT-CONNECTION tasks: the task string must include (1) target service, (2) account/handle/business, (3) intended outcome, (4) whether user-side auth is expected. If any of those is unclear, ASK before delegating. If the task requires `/mcp`, OAuth approval, or 2FA, surface that to the user first instead of spawning a worker that will bail with WORK_NEEDS_INPUT. Keep OAuth/account-connection work on lane='build'.",
  parameters: submitParameters,
  async execute(args) {
    const task = String(args.task || "").trim();
    if (!task) return { content: "op_submit requires a 'task' description.", isError: true };

    const sessionId = sessionIdOf(args) ?? "";
    let op;
    try {
      op = await buildOpFromArgs(args);
    } catch (e) {
      if (e instanceof WorkRootRefused) return { content: e.message, isError: true };
      throw e;
    }
    await configureDelegatedRuntime(op, sessionId);
    const startMs = Date.now();
    canonicalLoopEntry(op, { sessionId: delegatedOwnerSessionId(op.id, sessionId) });
    if (sessionId) trackOpForSession(op.id, sessionId, task);
    const waited = await waitUnlessSentNow(awaitCanonicalOp(op.id, 30 * 60 * 1000));
    if (!waited) {
      return asyncSessionStarted(op.id, `op ${op.id} is running. The user wanted their message read now, so this call stopped waiting for it; the op keeps running. Do not submit it again. Read their message first; op_status(op_id="${op.id}") says how far it is, op_wait waits for its result.`);
    }
    const result = waited.done;
    const wallMs = Date.now() - startMs;

    if (!result) {
      return {
        content: `op ${op.id} did not complete within 30 min. Call op_status(op_id="${op.id}") to check.`,
        isError: true,
      };
    }

    // Same rendering op_wait gives — this tool IS op_submit_async + op_wait.
    // A partial child (stopped at a checkpoint) opens with the PARTIAL line,
    // then the child's final text, and is not an error (op-result-summary.ts).
    return formatAwaitedOpResult(op.id, result, wallMs);
  },
};
