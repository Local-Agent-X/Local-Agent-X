// The newer Claude models write their note to the user between tool calls as
// a thinking block. A request for one of them asks the API to mark those
// notes (`display: "updates"`, with its beta), and a lane that refuses the
// setting is sent `"summarized"` from then on, as every request was before.
import { afterEach, describe, expect, it, vi } from "vitest";

import { streamViaAPI } from "./stream-api.js";
import { PROGRESS_UPDATES_BETA, refusesProgressUpdates, resetThinkingDisplayForTest, thinkingDisplayFor } from "./thinking-display.js";
import type { StreamEvent } from "./types.js";

const frames = (events: Array<Record<string, unknown>>) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const NOTE = "The build passes. Running the tests it reaches next.";
const WITH_UPDATE = frames([
  { type: "message_start", message: { usage: { input_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-reasoning" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: NOTE } },
  { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "sig-note" } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "bash", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{}" } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
]);
const refusal = (message: string) => JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } });
const UNKNOWN_DISPLAY = refusal("thinking.display: Input should be 'summarized' or 'omitted'");

interface Sent { beta: string | undefined; thinking: unknown; authorization: string | undefined }

/** Answers each request with the next reply (the last one repeats). */
function stubReplies(...replies: Array<{ status: number; body: string }>): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ beta: headers["anthropic-beta"], thinking: JSON.parse(init.body as string).thinking, authorization: headers.authorization });
    const reply = replies[Math.min(sent.length - 1, replies.length - 1)];
    return new Response(reply.body, { status: reply.status });
  }));
  return sent;
}

async function collect(model: string, token = "sk-ant-api03-test"): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of streamViaAPI({ token, model, messages: [{ role: "user", content: "hi" }], systemPrompt: "test" })) out.push(ev);
  return out;
}

afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock("../auth/anthropic.js"); resetThinkingDisplayForTest(); });

describe("which display a model is asked for", () => {
  it.each(["claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-2", "claude-mythos-5-1", "claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5"])(
    "%s writes progress updates: updates", (model) => expect(thinkingDisplayFor(model)).toBe("updates"),
  );

  // These write their notes as text, so their thinking is reasoning alone.
  it.each(["claude-opus-5", "claude-sonnet-5", "claude-opus-4-8", "claude-sonnet-4-6", "claude-haiku-5-5", "claude-mythos-5"])(
    "%s does not: summarized", (model) => expect(thinkingDisplayFor(model)).toBe("summarized"),
  );
});

// Voice reads the reply's text aloud as it streams. A note turned into text
// would be read out between the tool calls, so a spoken reply leaves it where
// it was before: in the thinking, which voice never speaks.
describe("a request whose reply is read aloud", () => {
  it("asks for summaries with no beta on a model that writes progress updates, and the note stays reasoning", async () => {
    expect(thinkingDisplayFor("claude-sonnet-5-5", true)).toBe("summarized");
    const sent = stubReplies({ status: 200, body: WITH_UPDATE });
    const events: StreamEvent[] = [];
    for await (const ev of streamViaAPI({ token: "direct-oauth:tok", model: "claude-sonnet-5-5", spokenReply: true, messages: [{ role: "user", content: "hi" }], systemPrompt: "test" })) events.push(ev);
    expect(sent[0].thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(sent[0].beta).not.toContain(PROGRESS_UPDATES_BETA);
    expect(events.some((e) => e.type === "progress_update")).toBe(false);
    expect(events.filter((e) => e.type === "thinking" && e.delta)).toEqual([{ type: "thinking", delta: NOTE }]);
    expect(events.filter((e) => e.type === "text")).toEqual([]);
  });
});

describe("a request for a model that writes progress updates", () => {
  it("asks for them with the beta on an API key, and reports the note apart from the reasoning", async () => {
    const sent = stubReplies({ status: 200, body: WITH_UPDATE });
    const events = await collect("claude-fable-5-2");
    expect(sent).toHaveLength(1);
    expect(sent[0].thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(sent[0].beta).toBe(PROGRESS_UPDATES_BETA);
    expect(events.filter((e) => e.type === "progress_update")).toEqual([{ type: "progress_update", delta: NOTE }]);
    expect(events.filter((e) => e.type === "thinking" && e.delta)).toEqual([]);
    // Both blocks still go back to the model on the next step.
    expect(events.find((e) => e.type === "done")?.thinkingBlocks).toEqual([
      { type: "thinking", thinking: "", signature: "sig-reasoning" },
      { type: "thinking", thinking: NOTE, signature: "sig-note" },
    ]);
  });

  it("adds the beta to the subscription's own on the sign-in lane", async () => {
    const sent = stubReplies({ status: 200, body: WITH_UPDATE });
    await collect("claude-fable-5-2", "direct-oauth:tok");
    expect(sent[0].thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(sent[0].beta?.split(",")).toEqual(expect.arrayContaining(["oauth-2025-04-20", "claude-code-20250219", PROGRESS_UPDATES_BETA]));
  });

  it("a model that writes its notes as text is asked for summaries, with no beta", async () => {
    const sent = stubReplies({ status: 200, body: WITH_UPDATE });
    const events = await collect("claude-opus-4-8");
    expect(sent[0].thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(sent[0].beta).toBeUndefined();
    expect(events.filter((e) => e.type === "thinking" && e.delta)).toEqual([{ type: "thinking", delta: NOTE }]);
    expect(events.some((e) => e.type === "progress_update")).toBe(false);
  });
});

describe("a lane that refuses the setting", () => {
  it("gets the same request again as summarized, in the same turn, and every later one that way", async () => {
    const sent = stubReplies({ status: 400, body: UNKNOWN_DISPLAY }, { status: 200, body: WITH_UPDATE });
    const events = await collect("claude-fable-5-2");
    expect(sent.map((s) => s.thinking)).toEqual([{ type: "adaptive", display: "updates" }, { type: "adaptive", display: "summarized" }]);
    expect(sent[1].beta).toBeUndefined();
    expect(events.some((e) => e.type === "error")).toBe(false);
    // With summaries nothing marks the note, so it is reasoning again.
    expect(events.filter((e) => e.type === "thinking" && e.delta)).toEqual([{ type: "thinking", delta: NOTE }]);
    await collect("claude-fable-5-2");
    expect(sent).toHaveLength(3);
    expect(sent[2].thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it.each([
    ["a refused beta header", `Unexpected value(s) \`${PROGRESS_UPDATES_BETA}\` for the \`anthropic-beta\` header.`],
    ["the field named under its thinking type", "thinking.adaptive.display: Input should be 'summarized' or 'omitted'"],
    ["the value named without the field's path", "'updates' is not a valid value for display"],
  ])("%s is the same refusal", (_what, message) => {
    expect(refusesProgressUpdates("updates", 400, refusal(message))).toBe(true);
    expect(thinkingDisplayFor("claude-fable-5-2")).toBe("summarized");
  });

  it("any other 400 is reported once, and the setting stays", async () => {
    const sent = stubReplies({ status: 400, body: refusal("messages.3: `tool_use` ids were found without `tool_result` blocks") });
    const events = await collect("claude-fable-5-2");
    expect(sent).toHaveLength(1);
    expect(events.find((e) => e.type === "error")?.error).toMatch(/^Anthropic 400: /);
    expect(thinkingDisplayFor("claude-fable-5-2")).toBe("updates");
  });

  it("a request that never asked for updates is not one", () => {
    expect(refusesProgressUpdates("summarized", 400, UNKNOWN_DISPLAY)).toBe(false);
    expect(refusesProgressUpdates("updates", 529, UNKNOWN_DISPLAY)).toBe(false);
    expect(thinkingDisplayFor("claude-fable-5-2")).toBe("updates");
  });
});

describe("a refreshed sign-in", () => {
  it("sends the request again with the new token and the same beta", async () => {
    vi.doMock("../auth/anthropic.js", () => ({ getAnthropicDirectToken: async () => "fresh-token" }));
    const sent = stubReplies({ status: 401, body: refusal("Invalid bearer token") }, { status: 200, body: WITH_UPDATE });
    const events = await collect("claude-fable-5-2", "direct-oauth:stale");
    expect(sent.map((s) => s.authorization)).toEqual(["Bearer stale", "Bearer fresh-token"]);
    expect(sent[1].beta?.split(",")).toContain(PROGRESS_UPDATES_BETA);
    expect(sent[1].thinking).toEqual({ type: "adaptive", display: "updates" });
    expect(events.some((e) => e.type === "progress_update")).toBe(true);
  });
});
