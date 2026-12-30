// A round is counted as the request that was answered, where the adapter sent
// another one than it composed: the real adapters, over a scripted wire.
import { beforeEach, describe, expect, it, vi } from "vitest";

const wire = vi.hoisted(() => ({ replies: [] as Array<{ status?: number; body: string }>, sent: [] as Array<Record<string, unknown>> }));
vi.mock("../../context-manager/model-windows.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../context-manager/model-windows.js")>()),
  resolveContextWindow: () => ({ tokens: 1_000_000, provenance: "probed" as const }),
}));

import type { Op } from "../../ops/types.js";
import type { TurnInput } from "../adapter-contract.js";
import { createOpenAICompatAdapter } from "../adapters/openai-compat.js";
import { commitTurnInput, type CommittableTurn } from "./commit-input.js";

const op = {
  id: "op_1", type: "chat_turn",
  contextPack: { promptTelemetry: { sections: [{ id: "core-identity", estimatedTokens: 100, spentOn: "system_prompt" }], toolSchemaFormat: "openai-chat" } },
} as unknown as Op;
const input = {
  opId: "op_1", turnIdx: 1, messages: [{ messageId: "u1", role: "user", content: { text: "hi" } }],
  tools: ["look", "mcp_garden_water"].map((name) => ({ name, description: "d", inputSchema: { type: "object", properties: {} } })),
} as unknown as TurnInput;

const sse = (...chunks: object[]) => ({ body: [...chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("") });
const chunk = (delta: object, finish: string | null = null) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const said = sse(chunk({ role: "assistant", content: "hello" }), chunk({}, "stop"));
const nothing = sse(chunk({ role: "assistant", content: "" }), chunk({}, "stop"));

beforeEach(() => {
  wire.sent = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: { body: string }) => {
    wire.sent.push(JSON.parse(init.body) as Record<string, unknown>);
    const { status = 200, body } = wire.replies.shift()!;
    return new Response(body, { status, headers: { "content-type": status === 200 ? "text/event-stream" : "application/json" } });
  }));
});

/** The parts of the round this adapter ran, as the turn's commit reads them. */
async function partsOf(model: string, replies: typeof wire.replies) {
  wire.replies = replies;
  const adapter = createOpenAICompatAdapter({ model, baseURL: "https://api.example.test/v1", apiKey: "k" });
  const result = await adapter.runTurn(input, () => {});
  const commit = commitTurnInput({
    op, turnIdx: 1, input, pendingRedirect: null, toolSummary: [], toolDispatchMs: 0, directive: null, learningSessionId: null,
    call: { result, observedTools: [], modelMs: 1 }, outcome: { terminalReason: "done", allMessages: [], terminalOutcome: null },
  } as unknown as CommittableTurn);
  return commit.contextSpend!([])!.parts;
}

describe("the parts of a round whose request changed on the way", () => {
  it("lists the tools of a request that carried them", async () => {
    const parts = await partsOf("m-plain", [said]);
    expect(wire.sent.map((b) => "tools" in b)).toEqual([true]);
    expect(parts.tools).toBeGreaterThan(0);
    expect(parts.connected_tools).toBeGreaterThan(0);
  });

  it("lists none when an empty reply was asked for again without them", async () => {
    const parts = await partsOf("m-empty", [nothing, said]);
    expect(wire.sent.map((b) => (b.tools as unknown[] | undefined)?.length ?? 0)).toEqual([2, 0]);
    expect([parts.tools, parts.connected_tools]).toEqual([undefined, undefined]);
  });

  it("lists none for a model that takes no tools, on the round that found out and after it", async () => {
    const refused = { status: 400, body: JSON.stringify({ error: { message: "m-refuses does not support tools" } }) };
    for (const replies of [[refused, said], [said]]) {
      const parts = await partsOf("m-refuses", replies);
      expect("tools" in wire.sent.at(-1)!).toBe(false);
      expect([parts.tools, parts.connected_tools]).toEqual([undefined, undefined]);
    }
  });
});
