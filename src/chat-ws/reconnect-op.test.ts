// A device that missed a turn's end gets the pictures and videos its tools sent.
//
// The rows here are the ones the product writes: a scripted model asks for the
// tools, and the real turn loop, chat dispatcher and store do the rest. A
// hand-written row once carried a role no op row has, and hid that a
// reconnecting device got none of them.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket } from "ws";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Adapter } from "../canonical-loop/adapter-contract.js";
import type { PreparedAgentRequest } from "../agent-request/types.js";
import type { Op } from "../ops/types.js";
import type { ToolDefinition, ToolResult } from "../types.js";

// op-store binds its folder from the data dir at import, so the override must
// be in place before the dynamic imports below.
const prevLaxDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-reconnect-op-"));
process.env.LAX_DATA_DIR = dataDir;

const { awaitCanonicalOp, awaitIdle, canonicalLoopEntry, readOpMessages, registerAdapterForOp, resetCanonicalRuntime, resetScheduler } =
  await import("../canonical-loop/index.js");
const { makeChatToolDispatcher } = await import("../canonical-loop/chat-tool-dispatcher.js");
const { registerToolDispatcherForOp } = await import("../canonical-loop/runtime.js");
const { seedOpMessages } = await import("../canonical-loop/chat-runner/seed-messages.js");
const { setAriRequired } = await import("../ari-kernel/state.js");
const { withStubTools } = await import("../tool-execution/stub-tool-policy.test-helper.js");
const { workspaceRoot } = await import("../config.js");
const { handleReconnectOp } = await import("./reconnect-op.js");

beforeAll(() => setAriRequired(false));
afterAll(() => {
  setAriRequired(true);
  resetCanonicalRuntime();
  resetScheduler();
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(dataDir, { recursive: true, force: true });
});

/** A tool that delivers one workspace file, as send_video and generate_image do. */
function mediaTool(name: string, kind: "video" | "image", file: string): ToolDefinition {
  const path = join(workspaceRoot(), `${kind}s`, file);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "x");
  return {
    name, description: "", parameters: { type: "object", properties: {} }, readOnly: true,
    execute: async (): Promise<ToolResult> => ({ content: "Sent.", _media: { kind, path, mime: kind === "video" ? "video/mp4" : "image/png" } }),
  } as unknown as ToolDefinition;
}

/** One round calling each tool, then the reply. */
function callsThenReplies(tools: ToolDefinition[], reply: string): Adapter {
  const providerState = { adapterName: "fake", adapterVersion: "1", providerPayload: null };
  return {
    name: "fake", version: "1",
    async runTurn(input, report) {
      if (input.turnIdx > 0) {
        report({ kind: "message_finalized", message: { messageId: "am-reply", role: "assistant", content: { text: reply } } });
        return { providerState, terminalReason: "done", modelStop: "ended" };
      }
      for (const t of tools) report({ kind: "tool_call_requested", call: { toolCallId: `call-${t.name}`, tool: t.name, args: {} } });
      const toolCalls = tools.map((t) => ({ id: `call-${t.name}`, name: t.name, arguments: "{}" }));
      report({ kind: "message_finalized", message: { messageId: "am-calls", role: "assistant", content: { text: "", toolCalls } } });
      return { providerState, modelStop: "continue" };
    },
    async abort() { /* scripted turns have nothing in flight */ },
  };
}

/** Run the turn, then reconnect from the start: the `done` events the socket gets. */
async function doneAfterReconnect(id: string, tools: ToolDefinition[], reply: string, history: ChatCompletionMessageParam[] = []) {
  const op = {
    id, type: "freeform", task: "send it", contextPack: {}, lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] }, ownerId: "local-user", visibility: "private",
    status: "pending", createdAt: new Date().toISOString(), attemptCount: 0, model: "fake-test-model",
  } as unknown as Op;
  if (history.length > 0) seedOpMessages(id, { cleanHistory: history, images: [] } as unknown as PreparedAgentRequest, "send it");
  registerAdapterForOp(id, () => callsThenReplies(tools, reply));
  registerToolDispatcherForOp(id, makeChatToolDispatcher({
    tools, security: undefined as never, toolPolicy: withStubTools(tools.map((t) => t.name)),
    sessionId: `s-${id}`, callContext: "local", opId: id,
  }));
  canonicalLoopEntry(op);
  expect((await awaitCanonicalOp(id, 10_000))?.status).toBe("completed");
  await awaitIdle(5_000);
  expect(readOpMessages(id).filter((r) => r.role === "tool_result" && (r.content as { result?: { media?: unknown } }).result?.media)).toHaveLength(tools.length);

  const frames: Array<{ event?: Record<string, unknown> }> = [];
  const ws = { send: (raw: string) => frames.push(JSON.parse(raw)), on: () => undefined } as unknown as WebSocket;
  await handleReconnectOp(ws, `s-${id}`, id, -1);
  return frames.flatMap((f) => (f.event?.type === "done" ? [f.event] : []));
}

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

describe("reconnecting to a turn whose tools sent media", () => {
  it("the done event lists the video a tool sent, which the reply does not name", async () => {
    const done = await doneAfterReconnect("op_reconnect_one", [mediaTool("send_video", "video", "clip.mp4")], "Here it is.");
    expect(done).toEqual([{ type: "done", usage, files: [{ path: "/files/videos/clip.mp4", name: "clip.mp4", kind: "video" }] }]);
  }, 20_000);

  it("a file both sent and named is listed once, and one the device plays from its tool's result is not listed", async () => {
    const tools = [mediaTool("send_video", "video", "named.mp4"), mediaTool("send_image", "image", "shot.png"), mediaTool("generate_image", "image", "made.png")];
    const [done] = await doneAfterReconnect("op_reconnect_batch", tools, "Sent `workspace/videos/named.mp4`.");
    expect((done.files as Array<{ path: string }>).map((f) => f.path)).toEqual(["/files/videos/named.mp4", "/files/images/shot.png"]);
  }, 20_000);

  it("what an earlier turn of the chat sent is not listed again", async () => {
    mediaTool("send_video", "video", "earlier.mp4");
    const history = [
      { role: "user", content: "send the first" },
      { role: "assistant", content: "", tool_calls: [{ id: "old", type: "function", function: { name: "send_video", arguments: '{"path":"earlier.mp4"}' } }] },
      { role: "tool", tool_call_id: "old", content: "Sent.", _status: "ok", _media: { kind: "video", path: join(workspaceRoot(), "videos", "earlier.mp4"), mime: "video/mp4" } },
      { role: "assistant", content: "Sent the first." },
    ] as unknown as ChatCompletionMessageParam[];
    const [done] = await doneAfterReconnect("op_reconnect_history", [mediaTool("send_video", "video", "later.mp4")], "Here it is.", history);
    expect((done.files as Array<{ path: string }>).map((f) => f.path)).toEqual(["/files/videos/later.mp4"]);
  }, 20_000);
});
