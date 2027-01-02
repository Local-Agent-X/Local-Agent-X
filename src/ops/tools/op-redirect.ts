/**
 * op_redirect — inject a latest-wins instruction into a running op. The
 * worker picks it up at the next safe boundary, no mid-step interrupt.
 */

import type { ToolDefinition } from "../../types.js";
import { looserThereRefusal } from "../../autonomy/chat-profile.js";
import { executionSessionOf, opRedirect, opTakeWordsFrom } from "../../canonical-loop/index.js";
import { delegatingStarter } from "../delegation.js";
import { readOp } from "../op-store.js";
import { opOutOfReach } from "./op-reach.js";
import { operationIdOf, sessionIdOf } from "../../tool-execution/internal-args.js";

export const opRedirectTool: ToolDefinition = {
  name: "op_redirect",
  description: "Inject a new instruction into a running op. Cooperative — the worker reads it at the next safe boundary, doesn't interrupt the current step. Latest-wins: a second redirect overwrites the first if applied before the worker picks it up.",
  parameters: {
    type: "object",
    properties: {
      op_id: { type: "string", description: "The opId returned from op_submit_async / op_submit." },
      instruction: { type: "string", description: "Plain-English instruction to inject into the worker's context." },
    },
    required: ["op_id", "instruction"],
  },
  async execute(args) {
    const opId = String(args.op_id);
    const instruction = String(args.instruction || "").trim();
    if (!instruction) return { content: "op_redirect requires an 'instruction'", isError: true };
    const sessionId = sessionIdOf(args) ?? "";
    const callerOpId = operationIdOf(args);
    const outOfReach = opOutOfReach(opId, sessionId, callerOpId);
    if (outOfReach) return { content: `op_redirect: ${outOfReach}`, isError: true };
    const target = readOp(opId);
    const looser = target && looserThereRefusal(sessionId, executionSessionOf(target));
    if (looser) return { content: `op_redirect: ${looser}`, isError: true };
    // Words from work someone else started make the op theirs first.
    const refused = opTakeWordsFrom(opId, delegatingStarter(sessionId, callerOpId));
    if (refused) return { content: `op_redirect: ${refused}`, isError: true };
    const res = opRedirect(opId, instruction, "op_redirect");
    return {
      content: res.ok
        ? `Instruction injected into ${opId}. Worker will pick it up at next safe boundary.`
        : `op ${opId} not running`,
      isError: !res.ok,
    };
  },
};
