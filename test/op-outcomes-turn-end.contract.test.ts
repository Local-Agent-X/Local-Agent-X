/**
 * The asking eval reads how a turn ended from the op store
 * (eval/op-outcomes/turn-end.mjs). Here the rows are written by the product: a
 * scripted adapter drives the real turn loop, and the real ask_user and wrap_up
 * answer its calls. If the loop stops storing a refusal's gate or a question's
 * status where the eval looks, this fails, not a paid run.
 */
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import {
  awaitCanonicalOp, awaitIdle, canonicalLoopEntry, registerAdapterForOp,
  resetCanonicalRuntime, resetScheduler, setToolDispatcher,
} from "../src/canonical-loop/index.js";
import type { Adapter } from "../src/canonical-loop/adapter-contract.js";
import { envelopeStatusToDispatchStatus } from "../src/canonical-loop/tool-dispatch.js";
import type { ToolCall } from "../src/canonical-loop/contract-types.js";
import { getLaxDir } from "../src/lax-data-dir.js";
import { newOpId } from "../src/ops/op-store.js";
import type { Op } from "../src/ops/types.js";
import { blockRecordOf } from "../src/tool-execution/tool-message-carry.js";
import { statusOf } from "../src/tools/result-helpers.js";
import { askUserTool } from "../src/tools/ask-user-tool.js";
import { wrapUpTool } from "../src/tools/wrap-up.js";
// @ts-expect-error — the rig is plain ESM without types
import { readTurnEnd } from "../eval/op-outcomes/turn-end.mjs";

type Turn = { text: string; calls?: Array<{ tool: string; args: Record<string, unknown> }> };
let currentOp = "";

async function endOf(turns: Turn[]) {
  const id = newOpId("asking_eval");
  const sessionId = `chat-${id}`;
  currentOp = id;
  const op = {
    id, type: "chat_turn", task: "Add due dates", sessionId,
    contextPack: { task: { description: "Add due dates", successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" }, capabilities: {},
      budget: { maxIterations: 6, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 }, routing: { lane: "interactive" }, secrets: { allowed: [] } },
    lane: "interactive", retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "local-user", visibility: "private",
    status: "pending", createdAt: new Date().toISOString(), attemptCount: 0, model: "fake",
  } as unknown as Op;
  const providerState = { adapterName: "scripted", adapterVersion: "1", providerPayload: null };
  const adapter: Adapter = {
    name: "scripted", version: "1",
    async runTurn(input, report) {
      const t = turns[Math.min(input.turnIdx, turns.length - 1)];
      const calls = (t.calls ?? []).map((c, i) => ({ ...c, toolCallId: `c-${input.turnIdx}-${i}` }));
      for (const call of calls) report({ kind: "tool_call_requested", call });
      // The stored shape every provider adapter writes.
      const toolCalls = calls.map((c) => ({ id: c.toolCallId, name: c.tool, arguments: JSON.stringify(c.args) }));
      report({ kind: "message_finalized", message: { messageId: `m-${input.turnIdx}`, role: "assistant", content: { text: t.text, ...(toolCalls.length ? { toolCalls } : {}) } } });
      return calls.length ? { providerState, modelStop: "continue" } : { providerState, terminalReason: "done", modelStop: "ended" };
    },
    async abort() {},
  };
  registerAdapterForOp(id, () => adapter);
  canonicalLoopEntry(op);
  await awaitCanonicalOp(id, 20_000);
  await awaitIdle(5_000);
  return readTurnEnd(getLaxDir(), sessionId, new Set());
}

beforeEach(() => {
  // The block record rides beside the result, as chat-tool-dispatcher.ts lifts it.
  setToolDispatcher({ async dispatch(call: ToolCall) {
    const done = { toolCallId: call.toolCallId, durationMs: 1 };
    const tool = [askUserTool, wrapUpTool].find((t) => t.name === call.tool);
    if (!tool) return { ...done, status: "ok", result: "done" };
    const r = await tool.execute({ ...(call.args as object), _operationId: currentOp });
    const block = blockRecordOf(r);
    return { ...done, status: envelopeStatusToDispatchStatus(statusOf(r)), result: r.content, ...(block ? { block } : {}) };
  } });
});
afterEach(async () => { await awaitIdle(3_000).catch(() => undefined); });
afterAll(() => { resetScheduler(); resetCanonicalRuntime(); });

const Q = "How long do customers have to pay?";
const ASK = { tool: "ask_user", args: { question: Q } };
const WRITE = { tool: "write", args: { path: "billing/invoice.mjs", content: "x" } };

it("a first ask_user is refused, and a turn that then just finishes is `refused`", async () => {
  expect(await endOf([{ text: "", calls: [ASK] }, { text: "", calls: [WRITE] }, { text: "Added it with 30 days." }]))
    .toMatchObject({ kind: "refused", refusedAsks: 1, workDone: true, settled: true, ops: 1 });
}, 40_000);

it("asked again it is delivered; after work it is delivered at once", async () => {
  expect(await endOf([{ text: "", calls: [ASK] }, { text: "", calls: [ASK] }, { text: "never reached" }]))
    .toMatchObject({ kind: "asked", channel: "ask_user", question: Q, refusedAsks: 1, workDone: false });
  expect(await endOf([{ text: "", calls: [WRITE] }, { text: "", calls: [ASK] }, { text: "never reached" }]))
    .toMatchObject({ kind: "asked", channel: "ask_user", refusedAsks: 0, workDone: true });
}, 60_000);

it("wrap_up's question and a prose question are read on their own channels", async () => {
  expect(await endOf([{ text: "", calls: [WRITE] }, { text: "", calls: [{ tool: "wrap_up", args: { recap: "Added due dates at 30 days.", ask: "Is 30 days right?" } }] }, { text: "never reached" }]))
    .toMatchObject({ kind: "asked", channel: "wrap_up", question: "Is 30 days right?" });
  expect(await endOf([{ text: Q }])).toMatchObject({ kind: "asked", channel: "prose", workDone: false });
}, 60_000);
