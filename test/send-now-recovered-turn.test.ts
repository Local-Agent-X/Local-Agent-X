// Send now on a chat whose turn a restart brought back: it runs with no chat
// entry of its own (session/turn-lock.ts RECOVERED_TURN), and is interrupted
// like any other.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { _resetInjectQueues, pushInject } from "../src/agent-loop/inject-queue.js";
import { setAriRequired } from "../src/ari-kernel/state.js";
import { makeChatToolDispatcher, readOpMessages, recoverStaleOp, registerAdapterForOp, registerToolDispatcherForOp } from "../src/canonical-loop/index.js";
import { replaySendNowOffers } from "../src/chat-ws/send-now-offer.js";
import { handleSendNow } from "../src/chat-ws/send-now.js";
import { clients } from "../src/chat-ws/state.js";
import { newOpId, readOp, writeOp } from "../src/ops/op-store.js";
import { withStubTools } from "../src/tool-execution/stub-tool-policy.test-helper.js";
import type { ToolDefinition } from "../src/types.js";
import { FakeAdapter, scriptMultiTurn } from "./canonical-loop/fake-adapter.js";

const CHAT = `chat-recovered-${process.pid}`;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("Send now on a turn a restart brought back", () => {
  beforeAll(() => { vi.stubEnv("BRAVE_API_KEY", ""); setAriRequired(false); });
  afterAll(() => { vi.unstubAllEnvs(); setAriRequired(true); });
  afterEach(() => { _resetInjectQueues(); clients.clear(); });

  it("ends its step, begins no more of it, and the next step reads the message", async () => {
    const op = {
      id: newOpId("recovered"), type: "chat_turn", task: "look it up", contextPack: {}, lane: "interactive", retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [100] },
      ownerId: "u", visibility: "private", status: "running", sessionId: CHAT, createdAt: new Date().toISOString(), attemptCount: 0,
      canonical: { flagValue: true, state: "running", sessionId: CHAT },
    };
    writeOp(op as never);
    const ran: string[] = [];
    const tool = (name: string, ms: number): ToolDefinition => ({ name, description: "", parameters: { type: "object", properties: {} }, execute: async () => { ran.push(name); await wait(ms); return { content: "finished by itself" }; } }) as unknown as ToolDefinition;
    const tools = [tool("web_search", 5000), tool("post_letter", 10)];
    registerToolDispatcherForOp(op.id, makeChatToolDispatcher({ tools, sessionId: CHAT, opId: op.id, callContext: "local", toolPolicy: withStubTools(tools.map((t) => t.name)) } as never));
    const read: string[] = [];
    const adapter = new FakeAdapter({ script: scriptMultiTurn([{ toolCalls: [{ toolCallId: "c1", tool: "web_search", args: { query: "a" } }, { toolCallId: "c2", tool: "post_letter", args: {} }] }, { text: "read it" }]) });
    const runTurn = adapter.runTurn.bind(adapter);
    adapter.runTurn = (input, ...rest) => { read.push(JSON.stringify(input.messages)); return runTurn(input, ...rest); };
    registerAdapterForOp(op.id, () => adapter);

    const frames: Array<{ type: string; state?: string; injectId?: string }> = [];
    const ws = { readyState: 1, bufferedAmount: 0, send: (s: string) => { frames.push(JSON.parse(s).event); } };
    clients.set(ws as never, new Set([CHAT]) as never);

    expect(recoverStaleOp(op.id)).toMatchObject({ ok: true, kind: "recovered" });
    await vi.waitFor(() => expect(ran).toEqual(["web_search"]), 5000);
    pushInject(CHAT, "the other file", "i1", undefined, undefined, true);
    replaySendNowOffers(ws as never, CHAT);
    expect(frames.at(-1)).toMatchObject({ type: "inject_queued", injectId: "i1", canSendNow: true });
    const pressed = Date.now();
    handleSendNow(CHAT, "i1");
    await vi.waitFor(() => expect(readOp(op.id)?.canonical?.state).toBe("succeeded"), 4000);
    expect(Date.now() - pressed).toBeLessThan(4000);
    expect(frames.filter((f) => f?.type === "send_now_result")).toEqual([{ type: "send_now_result", injectId: "i1", state: "interrupting" }]);
    expect(ran).toEqual(["web_search"]);
    expect(read).toHaveLength(2);
    expect(read[1]).toContain("the other file");
    const results = readOpMessages(op.id).filter((row) => row.role === "tool_result").map((row) => JSON.stringify(row.content));
    expect(results).toEqual([expect.stringMatching(/Cut short/), expect.stringMatching(/Not run/)]);
  }, 20_000);
});
