// Regression for the theme-5 finding "self_edit intent gate fails OPEN —
// priorMessages never wired". makeChatToolDispatcher used to pass
// `priorMessages: undefined` into executeToolCalls, so every canonical-path
// resolve-phase guard that reads prior turns (self_edit's intent gate AND the
// session-repeat dedup) ran against an empty array and silently failed open.
//
// The fix reads the op's persisted messages (via the canonical
// opMessageRowToChatParam adapter) on each dispatch. This test proves the wire
// end-to-end through the dedup guard: a persisted prior identical tool call +
// result must short-circuit an identical re-dispatch WITHOUT re-executing the
// tool. If someone reverts the wiring to `undefined`, the tool re-runs and this
// fails.

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";

// A tool loaded mid-request joins the session's set as it loads.
const { rememberSessionTools } = vi.hoisted(() => ({ rememberSessionTools: vi.fn() }));
vi.mock("../agent-request/prepare-request/session-tool-memory.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agent-request/prepare-request/session-tool-memory.js")>();
  return { ...actual, rememberSessionTools: (...a: Parameters<typeof actual.rememberSessionTools>) => { rememberSessionTools(...a); actual.rememberSessionTools(...a); } };
});
import { makeChatToolDispatcher } from "./chat-tool-dispatcher.js";
import { appendOpMessage } from "./store.js";
import { setAriRequired } from "../ari-kernel/state.js";
import type { OpMessageRow } from "./types.js";
import type { ToolDefinition, ToolResult } from "../types.js";
import { withStubTools } from "../tool-execution/stub-tool-policy.test-helper.js";

// The tools these tests define; real names keep their real rules.
const STUB_POLICY = withStubTools(["echo", "timed_stub", "plain_stub"]);

let seq = 0;
function freshOpId(): string { return `op_dispatcher_test_${seq++}_${process.pid}`; }

/** A tool that records how many times it actually executes. */
function echoTool(calls: { n: number }): ToolDefinition {
  return {
    name: "echo",
    description: "",
    parameters: { type: "object", properties: { v: { type: "number" } } },
    execute: async (args: Record<string, unknown>): Promise<ToolResult> => {
      calls.n++;
      return { content: `FRESH:${JSON.stringify(args)}`, isError: false };
    },
  } as unknown as ToolDefinition;
}

function seedPriorCall(opId: string, argsJson: string, resultText: string, status: "ok" | "error" = "ok"): void {
  // Assistant turn that issued the tool call...
  appendOpMessage({
    messageId: "m-assistant", opId, turnIdx: 0, seqInTurn: 0,
    role: "assistant",
    content: { text: "", toolCalls: [{ id: "prior-1", name: "echo", arguments: argsJson }] },
    createdAt: new Date(0).toISOString(),
  } as OpMessageRow);
  // ...and the tool result it produced.
  appendOpMessage({
    messageId: "m-tool", opId, turnIdx: 0, seqInTurn: 1,
    role: "tool_result",
    content: { toolCallId: "prior-1", result: resultText, status },
    createdAt: new Date(0).toISOString(),
  } as OpMessageRow);
}

// EXP-20: a call by name to a tool the schema does not carry loads it the way
// a tool_search hit is loaded, then dispatches; an unknown name still gets the
// corrective. Reach equals tool_search's — no new capability, one fewer round.
describe("a tool called by name that the schema does not carry", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  it("is loaded from the registry and executed; an unknown name is still refused with the corrective", async () => {
    const { unifiedRegistry } = await import("../tools/registry.js");
    const calls = { n: 0 };
    const echo = echoTool(calls);
    unifiedRegistry.register(echo);
    try {
      const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
        tools: [],                       // the schema carries nothing
        security: undefined as never,
        sessionId: "s-byname",
        callContext: "local",
        opId: freshOpId(),
      });
      const res = await dispatcher.dispatch({ toolCallId: "call-byname", tool: "echo", args: { v: 7 } });
      const text = typeof res.result === "string" ? res.result : JSON.stringify(res.result);
      expect(text).toContain("FRESH");
      expect(calls.n).toBe(1);
      // Saved for the session now, so the next request ships it from the start.
      expect(rememberSessionTools).toHaveBeenCalledWith("s-byname", ["echo"]);

      const unknown = await dispatcher.dispatch({ toolCallId: "call-unknown", tool: "echoo", args: {} });
      const utext = typeof unknown.result === "string" ? unknown.result : JSON.stringify(unknown.result);
      expect(utext).toMatch(/Unknown tool "echoo"/);
      expect(calls.n).toBe(1);
    } finally {
      unifiedRegistry._resetForTesting();
    }
  });
});

describe("makeChatToolDispatcher wires priorMessages from op storage", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  it("dedups an identical re-dispatch against a persisted prior call — tool does NOT re-run", async () => {
    const opId = freshOpId();
    seedPriorCall(opId, JSON.stringify({ v: 1 }), "PRIOR_RESULT");

    const calls = { n: 0 };
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [echoTool(calls)],
      security: undefined as never,
      sessionId: "s-dedup",
      callContext: "local",
      opId,
    });

    const res = await dispatcher.dispatch({ toolCallId: "call-2", tool: "echo", args: { v: 1 } });

    const text = typeof res.result === "string" ? res.result : JSON.stringify(res.result);
    expect(text).toContain("[REPEATED CALL");
    expect(text).toContain("PRIOR_RESULT");
    expect(calls.n).toBe(0); // proves priorMessages reached the dedup guard
  });

  it("does NOT dedup a call with different args — tool runs (control)", async () => {
    const opId = freshOpId();
    seedPriorCall(opId, JSON.stringify({ v: 1 }), "PRIOR_RESULT");

    const calls = { n: 0 };
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [echoTool(calls)],
      security: undefined as never,
      sessionId: "s-control",
      callContext: "local",
      opId,
    });

    const res = await dispatcher.dispatch({ toolCallId: "call-3", tool: "echo", args: { v: 2 } });

    const text = typeof res.result === "string" ? res.result : JSON.stringify(res.result);
    expect(text).toContain("FRESH");
    expect(calls.n).toBe(1);
  });

  it("re-executes an identical call after a prior error so recovery can run", async () => {
    const opId = freshOpId();
    // The row's recorded status is what the guard reads (its carry), not the text.
    seedPriorCall(opId, JSON.stringify({ v: 1 }), "[error]\ntransient bridge timeout", "error");

    const calls = { n: 0 };
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [echoTool(calls)],
      security: undefined as never,
      sessionId: "s-error-retry",
      callContext: "local",
      opId,
    });

    const res = await dispatcher.dispatch({ toolCallId: "call-retry", tool: "echo", args: { v: 1 } });

    const text = typeof res.result === "string" ? res.result : JSON.stringify(res.result);
    expect(text).toContain("FRESH");
    expect(text).not.toContain("[REPEATED CALL");
    expect(calls.n).toBe(1);
  });
});

// The result's metadata rides the tool message (tool-message-carry.ts) and is
// lifted onto the dispatch result, so the turn loop writes it to the row; a
// tool that timed itself is the per-call duration, not the batch wall-clock.
describe("the dispatch result carries the tool message's metadata", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  const withResult = (name: string, result: ToolResult): ToolDefinition => ({
    name, description: "", parameters: { type: "object", properties: {} }, readOnly: true,
    execute: async (): Promise<ToolResult> => result,
  }) as unknown as ToolDefinition;

  it("exit code, duration and the rest ride `metadata`; durationMs is the tool's own", async () => {
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [withResult("timed_stub", { content: "boom", isError: true, status: "error", metadata: { exit_code: 1, duration_ms: 42, sandbox: "guarded" } })],
      security: undefined as never, sessionId: "s-metadata", callContext: "local", opId: freshOpId(),
    });
    const res = await dispatcher.dispatch({ toolCallId: "call-md", tool: "timed_stub", args: {} });
    expect(res.status).toBe("error");
    expect(res.metadata).toMatchObject({ exit_code: 1, duration_ms: 42, sandbox: "guarded" });
    expect(res.durationMs).toBe(42);
  });

  it("a result without metadata carries none and keeps the wall-clock duration", async () => {
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [withResult("plain_stub", { content: "fine" })],
      security: undefined as never, sessionId: "s-no-metadata", callContext: "local", opId: freshOpId(),
    });
    const res = await dispatcher.dispatch({ toolCallId: "call-plain", tool: "plain_stub", args: {} });
    expect(res.metadata).toBeUndefined();
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });
});

// A second station's session (2026-09-26): the model called `switch_tab` — an
// action of `browser` — as a tool. The kernel ran before the unknown-tool check, so
// the model was told "not in TOOL_CLASS_MAP — classify it … app bug", and the
// agent reviewing the session concluded the browser's tab actions were unmapped.
// The kernel stays REQUIRED here (the default), as in the product.
describe("a name that is not a tool is refused before the kernel", () => {
  const browserLike = {
    name: "browser",
    description: "",
    parameters: { type: "object", properties: { action: { type: "string", enum: ["navigate", "tabs", "switch_tab"] } } },
    execute: async (): Promise<ToolResult> => ({ content: "ran", isError: false }),
  } as unknown as ToolDefinition;

  const dispatchText = async (tool: string) => {
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [browserLike], security: undefined as never, sessionId: "s-unknown-first", callContext: "local", opId: freshOpId(),
    });
    const res = await dispatcher.dispatch({ toolCallId: `call-${tool}`, tool, args: {} });
    return typeof res.result === "string" ? res.result : JSON.stringify(res.result);
  };

  it("an action called as a tool is pointed at the tool that owns it, with no kernel text", async () => {
    const text = await dispatchText("switch_tab");
    expect(text).toContain('call browser with action="switch_tab"');
    expect(text).not.toMatch(/\[Ari\]|ARI kernel|TOOL_CLASS_MAP/);
  });

  it("any other unknown name gets the list of real tool names, with no kernel text", async () => {
    const text = await dispatchText("open_tab_now");
    expect(text).toMatch(/Unknown tool "open_tab_now"|Tool name typo/);
    expect(text).not.toMatch(/\[Ari\]|ARI kernel|TOOL_CLASS_MAP/);
  });
});

// A tool's picture is queued for a messaging bridge only on a turn that bridge
// delivers; the queue is on disk and nothing else sends it, so every desktop,
// phone, agent and scheduled run used to keep a copy of its screenshots.
describe("a tool's image is queued for a bridge only on a bridge turn", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  const screenshotTool = {
    name: "plain_stub",
    description: "",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: "took a screenshot", isError: false,
      _image: { path: "shot.png", question: "", mime: "image/png", b64: Buffer.from("png-bytes").toString("base64") },
    }),
  } as unknown as ToolDefinition;

  it.each([[true, 1], [false, 0]] as const)("queueMediaForBridge=%s queues %i image(s)", async (queueMediaForBridge, queued) => {
    const { readBridgeMedia } = await import("../bridge-media-queue.js");
    const { opDir } = await import("../ops/event-log.js");
    const { existsSync } = await import("node:fs");
    const { join } = await import("node:path");
    const opId = freshOpId();
    const dispatcher = makeChatToolDispatcher({ toolPolicy: STUB_POLICY,
      tools: [screenshotTool], security: undefined as never, sessionId: "s-media", callContext: "local", opId, queueMediaForBridge,
    });

    const res = await dispatcher.dispatch({ toolCallId: "call-shot", tool: "plain_stub", args: {} });

    // The result carries the picture either way: that is what the desktop and phone show.
    expect((res.result as { images?: unknown[] }).images).toHaveLength(1);
    expect(readBridgeMedia(opId)?.images.length ?? 0).toBe(queued);
    expect(existsSync(join(opDir(opId), "bridge-media.json"))).toBe(queued > 0);
  });
});
