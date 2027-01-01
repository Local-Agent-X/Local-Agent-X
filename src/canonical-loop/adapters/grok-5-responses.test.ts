/**
 * Grok 5 on the wire: every request goes over xAI's Responses API, at the
 * level the picker shows, and a step's encrypted reasoning goes back on the
 * next one. An earlier Grok keeps Chat Completions and never carries
 * those items there. Driven through the real adapters with only fetch stubbed.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));
vi.mock("../../auth/resolve.js", () => ({ resolveCredential: vi.fn(async () => ({ provider: "xai", credential: "tok", source: "env" })) }));

import { callXai } from "../../llm-dispatch/hosted.js";
import type { ReasoningEffort } from "../../providers/reasoning-effort.js";
import { usesXaiResponses } from "../../providers/xai-models.js";
import type { AdapterReport, TurnInput } from "../adapter-contract.js";
import type { CanonicalMessage } from "../contract-types.js";
import { createOpenAICompatAdapter } from "./openai-compat.js";

const XAI = "https://api.x.ai/v1";
const ITEM = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" };
const CALL = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "{}" };
const user: CanonicalMessage = { messageId: "u1", role: "user", content: { text: "go" } };
const toolRow: CanonicalMessage = { messageId: "t1", role: "tool_result", content: { toolCallId: "call_1|fc_1", result: "ok" } };

interface Sent { url: string; body: Record<string, unknown> & { input?: Array<Record<string, unknown>>; messages?: unknown[] } }

const sse = (events: unknown[]) => new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const message = (text: string) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const completed = (output: unknown[]) => [
  ...output.map((item) => ({ type: "response.output_item.done", item })),
  { type: "response.completed", response: { status: "completed", output, usage: { input_tokens: 10, output_tokens: 5 } } },
];
const chatReply = () => sse([{ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }]);

function stubFetch(responsesReply: () => Response): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init: { body: string }) => {
    const url = String(input);
    sent.push({ url, body: JSON.parse(init.body) });
    return url.endsWith("/responses") ? responsesReply() : chatReply();
  }));
  return sent;
}
afterEach(() => vi.unstubAllGlobals());

async function turn(model: string, messages: CanonicalMessage[], reasoningEffort?: ReasoningEffort) {
  const reports: AdapterReport[] = [];
  const adapter = createOpenAICompatAdapter({ model, baseURL: XAI, apiKey: "tok", systemPrompt: "sys", sessionId: "s1", reasoningEffort });
  const input = { opId: "op", turnIdx: 1, messages, tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }] } as unknown as TurnInput;
  const result = await adapter.runTurn(input, (r) => reports.push(r));
  const fin = reports.find((r) => r.kind === "message_finalized");
  return { result, row: fin?.kind === "message_finalized" ? fin.message : undefined };
}

describe("which Grok goes over the Responses API", () => {
  it("is every one from 5 on, at xAI only", () => {
    for (const m of ["grok-5-beta", "grok-5", "grok-5.1", "grok-10"]) expect(usesXaiResponses(XAI, m), m).toBe(true);
    for (const m of ["grok-4.7", "grok-4.20-0309-reasoning", "grok-3-mini", "grok-code-fast-1"]) expect(usesXaiResponses(XAI, m), m).toBe(false);
    expect(usesXaiResponses("https://openrouter.ai/api/v1", "grok-5-beta")).toBe(false);
  });

  it("holds for a chat turn", async () => {
    const sent = stubFetch(() => sse(completed([message("hello")])));
    const { result, row } = await turn("grok-5-beta", [user]);
    expect(sent.map((s) => s.url)).toEqual([`${XAI}/responses`]);
    expect(sent[0].body).toMatchObject({ model: "grok-5-beta", instructions: "sys", store: false, include: ["reasoning.encrypted_content"] });
    expect(result.terminalReason).toBe("done");
    expect(row?.content).toMatchObject({ text: "hello" });

    await turn("grok-4.7", [user]);
    expect(sent[1].url).toBe(`${XAI}/chat/completions`);
  });

  it("holds for a side call, images included, with no output cap to spend on reasoning", async () => {
    const sent = stubFetch(() => sse(completed([message("42")])));
    expect(await callXai("judge", "grok-5-beta", 0, 200, 5_000, ["iVBORw0KGgo="])).toBe("42");
    expect(sent[0].url).toBe(`${XAI}/responses`);
    expect(sent[0].body.reasoning).toMatchObject({ effort: "low" });
    expect(sent[0].body.max_output_tokens).toBeUndefined();
    expect((sent[0].body.input![0].content as Array<{ type: string }>).map((p) => p.type)).toEqual(["input_image", "input_text"]);
  });

  it("returns nothing from a side call that failed or was cut", async () => {
    stubFetch(() => new Response("no such model", { status: 404 }));
    expect(await callXai("judge", "grok-5-beta", 0, 200, 5_000)).toBeNull();
    stubFetch(() => sse([{ type: "response.output_text.delta", delta: "hal" }]));
    expect(await callXai("judge", "grok-5-beta", 0, 200, 5_000)).toBeNull();
  });
});

describe("Grok 5's thinking depth", () => {
  it.each([["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "max"]] as const)("%s is sent as %s", async (picked, wire) => {
    const sent = stubFetch(() => sse(completed([message("ok")])));
    await turn("grok-5-beta", [user], picked);
    expect(sent[0].body.reasoning).toMatchObject({ effort: wire });
  });
});

describe("Grok 5's encrypted reasoning", () => {
  it("is kept once on the row and sent back ahead of its call on the next step", async () => {
    const sent = stubFetch(() => sse(completed([ITEM, CALL])));
    const { row } = await turn("grok-5-beta", [user]);
    expect((row?.content as { reasoningPayload?: unknown }).reasoningPayload).toEqual({
      provider: "xai", model: "grok-5-beta", data: [{ type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC" }],
    });

    await turn("grok-5-beta", [user, row!, toolRow]);
    const input = sent[1].body.input!;
    expect(input.map((i) => i.type)).toEqual(["message", "reasoning", "function_call", "function_call_output"]);
    expect(input[1]).toEqual(ITEM);
    expect(input[3].call_id).toBe(input[2].call_id);
  });

  it("never reaches an earlier Grok, which is on Chat Completions", async () => {
    const sent = stubFetch(() => sse(completed([ITEM, CALL])));
    const { row } = await turn("grok-5-beta", [user]);
    await turn("grok-4.7", [user, row!, toolRow]);
    expect(sent[1].url).toBe(`${XAI}/chat/completions`);
    expect(JSON.stringify(sent[1].body)).not.toContain("ENC");
    expect(JSON.stringify(sent[1].body)).not.toContain("_reasoning");
  });
});
