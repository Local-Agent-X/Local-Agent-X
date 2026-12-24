import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { streamViaAPI } from "./stream-api.js";
import { resolveVoiceModel } from "../server/voice-model.js";
import { PROVIDERS } from "../providers/registry.js";
import type { StreamEvent, StreamOptions } from "./types.js";

// SSE body builder — each event as the API frames it on the wire.
function sse(events: Array<Record<string, unknown>>): string {
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function stubFetch(body: string): void {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
}

// Captures the request init so OAuth-path tests can assert headers + body.
function stubFetchCapturing(body: string): { calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> } {
  const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    return new Response(body, { status: 200 });
  }));
  return { calls };
}

async function collect(overrides: Partial<StreamOptions> = {}): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of streamViaAPI({
    token: "sk-ant-api03-test",
    model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "hi" }],
    systemPrompt: "test",
    ...overrides,
  })) out.push(ev);
  return out;
}

afterEach(() => vi.unstubAllGlobals());

describe("streamViaAPI — usage capture", () => {
  it("forwards cache read/write tokens from message_start into the done event", async () => {
    stubFetch(sse([
      { type: "message_start", message: { usage: { input_tokens: 12, cache_read_input_tokens: 300_000, cache_creation_input_tokens: 4_000 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
      { type: "message_delta", usage: { output_tokens: 5 }, delta: { stop_reason: "end_turn" } },
    ]));
    const events = await collect();
    const done = events.find(e => e.type === "done");
    expect(done?.usage).toEqual({
      inputTokens: 12,
      outputTokens: 5,
      cacheReadTokens: 300_000,
      cacheCreateTokens: 4_000,
    });
    expect(done?.stopReason).toBe("end_turn");
  });

  it("keeps cache fields undefined (not zero) when the API omits them", async () => {
    stubFetch(sse([
      { type: "message_start", message: { usage: { input_tokens: 40 } } },
      { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
      { type: "message_delta", usage: { output_tokens: 3 }, delta: { stop_reason: "end_turn" } },
    ]));
    const events = await collect();
    const done = events.find(e => e.type === "done");
    expect(done?.usage?.inputTokens).toBe(40);
    expect(done?.usage?.cacheReadTokens).toBeUndefined();
    expect(done?.usage?.cacheCreateTokens).toBeUndefined();
  });

  it("a zero cache read on a cold cache stays 0, not undefined", async () => {
    stubFetch(sse([
      { type: "message_start", message: { usage: { input_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 90_000 } } },
      { type: "message_delta", usage: { output_tokens: 2 }, delta: { stop_reason: "end_turn" } },
    ]));
    const events = await collect();
    const done = events.find(e => e.type === "done");
    expect(done?.usage?.cacheReadTokens).toBe(0);
    expect(done?.usage?.cacheCreateTokens).toBe(90_000);
  });
});

describe("streamViaAPI — max_tokens default derives from the model", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "x" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  it("defaults an unset max_tokens to the model's real output ceiling (opus-5 → 128K), not a legacy 8192", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5" });
    expect(cap.calls[0].body.max_tokens).toBe(128_000);
  });

  it("derives the lower Haiku 4.5 ceiling (64K) — a real per-model value, not a flat constant", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-haiku-4-5" });
    expect(cap.calls[0].body.max_tokens).toBe(64_000);
  });

  it("an explicit max_tokens still wins over the derived default", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", maxTokens: 512 });
    expect(cap.calls[0].body.max_tokens).toBe(512);
  });

  it("derives the ceiling on the OAuth path too (this is exactly where app builds truncated at 8192)", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "direct-oauth:sk-ant-oat-fake", model: "claude-opus-5", systemPrompt: "build" });
    expect(cap.calls[0].body.max_tokens).toBe(128_000);
  });
});

describe("streamViaAPI — direct-HTTP OAuth path", () => {
  const OAUTH = "direct-oauth:sk-ant-oat-fake";

  it("uses Bearer auth + Claude Code identity + system prefix (no x-api-key)", async () => {
    const cap = stubFetchCapturing(sse([
      { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
      { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
    ]));
    await collect({ token: OAUTH, model: "claude-fable-5", systemPrompt: "BE HELPFUL" });
    const { headers, body } = cap.calls[0];
    expect(headers.authorization).toBe("Bearer sk-ant-oat-fake");
    expect(headers["x-api-key"]).toBeUndefined();
    expect(headers["anthropic-beta"]).toContain("oauth-2025-04-20");
    // System becomes a two-block array whose FIRST block is the exact identity.
    expect(Array.isArray(body.system)).toBe(true);
    const sys = body.system as Array<{ text: string }>;
    expect(sys[0].text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(sys[1].text).toBe("BE HELPFUL");
  });

  it("keeps bare native tool names UNCHANGED on the wire (so Claude recognizes build_app)", async () => {
    const cap = stubFetchCapturing(sse([
      { type: "content_block_start", content_block: { type: "tool_use", id: "tu_1", name: "build_app" } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"name\":\"x\"}" } },
      { type: "content_block_stop" },
      { type: "message_delta", usage: { output_tokens: 4 }, delta: { stop_reason: "tool_use" } },
    ]));
    const events = await collect({
      token: OAUTH, model: "claude-fable-5",
      tools: [{ name: "build_app", description: "build an app", parameters: { type: "object" } }],
    });
    const sentTools = cap.calls[0].body.tools as Array<{ name: string }>;
    expect(sentTools[0].name).toBe("build_app");
    const call = events.find(e => e.type === "tool_call");
    expect(call?.name).toBe("build_app");
    expect(call?.arguments).toBe("{\"name\":\"x\"}");
  });

  it("promotes a single-underscore mcp_ MCP-server tool to mcp__ and reverses it back", async () => {
    const cap = stubFetchCapturing(sse([
      { type: "content_block_start", content_block: { type: "tool_use", id: "tu_2", name: "mcp__linear_get_issue" } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"id\":\"1\"}" } },
      { type: "content_block_stop" },
      { type: "message_delta", usage: { output_tokens: 4 }, delta: { stop_reason: "tool_use" } },
    ]));
    const events = await collect({
      token: OAUTH, model: "claude-fable-5",
      tools: [{ name: "mcp_linear_get_issue", description: "get a linear issue", parameters: { type: "object" } }],
    });
    // Outbound: promoted to the double-underscore form the billing lane accepts.
    const sentTools = cap.calls[0].body.tools as Array<{ name: string }>;
    expect(sentTools[0].name).toBe("mcp__linear_get_issue");
    // Inbound: reversed to LAX's original single-underscore name for dispatch.
    const call = events.find(e => e.type === "tool_call");
    expect(call?.name).toBe("mcp_linear_get_issue");
  });

  it("keeps x-api-key auth on the plain API-key path", async () => {
    const cap = stubFetchCapturing(sse([
      { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
      { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
    ]));
    await collect({ token: "sk-ant-api03-real", systemPrompt: "PLAIN" });
    const { headers } = cap.calls[0];
    expect(headers["x-api-key"]).toBe("sk-ant-api03-real");
    expect(headers.authorization).toBeUndefined();
  });
});

describe("streamViaAPI — prompt-cache breakpoints", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  it("sends system as the array form with an ephemeral breakpoint (API-key path)", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "PLAIN" });
    expect(cap.calls[0].body.system).toEqual([
      { type: "text", text: "PLAIN", cache_control: { type: "ephemeral" } },
    ]);
  });

  it("marks the LAST system block on the OAuth path so the identity prefix caches too", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "direct-oauth:sk-ant-oat-fake", model: "claude-fable-5", systemPrompt: "BE HELPFUL" });
    const sys = cap.calls[0].body.system as Array<{ text: string; cache_control?: { type: string } }>;
    expect(sys).toHaveLength(2);
    // Prefix caching covers everything ABOVE the marker — only the last block
    // needs it. A marker on the identity block would waste a breakpoint.
    expect(sys[0].cache_control).toBeUndefined();
    expect(sys[1].text).toBe("BE HELPFUL");
    expect(sys[1].cache_control).toEqual({ type: "ephemeral" });
  });

  it("omits system entirely when the prompt is empty (API-key path) — no empty block, no 400", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "" });
    // JSON.stringify drops undefined — the wire body must have NO system key.
    expect("system" in cap.calls[0].body).toBe(false);
  });

  it("sends identity-block-only with the breakpoint on it when the prompt is empty (OAuth path)", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "direct-oauth:sk-ant-oat-fake", model: "claude-fable-5", systemPrompt: "" });
    const sys = cap.calls[0].body.system as Array<{ text: string; cache_control?: { type: string } }>;
    expect(sys).toHaveLength(1);
    expect(sys[0].text).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
    expect(sys[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("keeps the tools breakpoint on the last tool alongside the system breakpoint", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      tools: [
        { name: "alpha", description: "a", parameters: { type: "object" } },
        { name: "beta", description: "b", parameters: { type: "object" } },
      ],
    });
    const body = cap.calls[0].body;
    const sentTools = body.tools as Array<{ name: string; cache_control?: { type: string } }>;
    expect(sentTools[0].cache_control).toBeUndefined();
    expect(sentTools[1].cache_control).toEqual({ type: "ephemeral" });
    const sys = body.system as Array<{ cache_control?: { type: string } }>;
    expect(sys[sys.length - 1].cache_control).toEqual({ type: "ephemeral" });
  });
});

describe("streamViaAPI — disableThinking (classifier path)", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "{}" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  it("legacy (non-adaptive) model: omits the thinking block and forwards temperature verbatim", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-sonnet-4-5", disableThinking: true, temperature: 0 });
    const { body } = cap.calls[0];
    expect(body.thinking).toBeUndefined();
    expect(body.temperature).toBe(0);
  });

  // Opus 5 / Sonnet 5 run ADAPTIVE when `thinking` is omitted — omission was
  // a silent no-op that kept burning thinking latency/tokens on exactly the
  // paths that asked for none (classifier verdicts, voice turns). The
  // documented off-switch is an explicit disabled block; Opus 4.7/4.8 accept
  // the same block, which pins the intent on the wire instead of leaning on
  // their omission default. Temperature still must not ride along — the whole
  // family returns 400 "`temperature` is deprecated for this model".
  it.each(["claude-opus-5", "claude-sonnet-5", "claude-opus-4-7", "claude-opus-4-8"])(
    "%s: sends an explicit thinking {type: 'disabled'} block and drops temperature",
    async (model) => {
      const cap = stubFetchCapturing(done);
      await collect({ model, disableThinking: true, temperature: 0 });
      const { body } = cap.calls[0];
      expect(body.thinking).toEqual({ type: "disabled" });
      // Parsed from the wire string, so an absent key means it was never sent.
      expect("temperature" in body).toBe(false);
    },
  );

  // 4.6 generation: omission IS the documented off-switch (adaptive must be
  // requested explicitly there) and {type: "disabled"} is not a documented
  // shape for it — the param stays off the wire.
  it.each(["claude-opus-4-6", "claude-sonnet-4-6"])(
    "%s: omits the thinking param entirely (omission = off on the 4.6 generation)",
    async (model) => {
      const cap = stubFetchCapturing(done);
      await collect({ model, disableThinking: true, temperature: 0 });
      const { body } = cap.calls[0];
      expect("thinking" in body).toBe(false);
      expect("temperature" in body).toBe(false);
    },
  );

  // Fable 5 / Mythos 5: thinking cannot be turned off — explicit disable
  // 400s and omission runs adaptive. The request must stay legal (no
  // thinking param, no temperature) and the dead flag must be LOUD: one
  // warning per model per process, not silence and not one line per call.
  it("always-on model (fable-5): omits thinking + temperature and warns once per process per model", async () => {
    const warnings: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      const cap = stubFetchCapturing(done);
      await collect({ model: "claude-fable-5", disableThinking: true, temperature: 0 });
      await collect({ model: "claude-fable-5", disableThinking: true, temperature: 0 });
      for (const call of cap.calls) {
        expect("thinking" in call.body).toBe(false);
        expect("temperature" in call.body).toBe(false);
      }
      const hits = warnings.filter(w => w.includes("disableThinking has no effect on claude-fable-5"));
      expect(hits).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("the no-effect warning is keyed per model — another always-on model still gets its own", async () => {
    const warnings: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      stubFetchCapturing(done);
      await collect({ model: "claude-mythos-5", disableThinking: true });
      expect(warnings.filter(w => w.includes("disableThinking has no effect on claude-mythos-5"))).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("still enables adaptive thinking when the flag is absent", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-sonnet-4-6" });
    expect(cap.calls[0].body.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  it("thinking-enabled adaptive model: `adaptive` shape and no temperature even when the caller passes one", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-fable-5", temperature: 0 });
    const { body } = cap.calls[0];
    expect((body.thinking as { type: string }).type).toBe("adaptive");
    expect("temperature" in body).toBe(false);
  });
});

describe("streamViaAPI — stable/volatile system split (voice cache profile)", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  it("splits the system prompt into [stable w/ 1-hour breakpoint, volatile uncached] at the given byte", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "STABLE-PART" + "VOLATILE", systemStablePrefixLen: 11 });
    expect(cap.calls[0].body.system).toEqual([
      { type: "text", text: "STABLE-PART", cache_control: { type: "ephemeral", ttl: "1h" } },
      { type: "text", text: "VOLATILE" },
    ]);
  });

  it("keeps the identity prefix + split blocks in order on the OAuth path", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "direct-oauth:sk-ant-oat-fake", model: "claude-fable-5", systemPrompt: "AB" + "cd", systemStablePrefixLen: 2 });
    const sys = cap.calls[0].body.system as Array<{ text: string; cache_control?: { type: string } }>;
    expect(sys).toHaveLength(3);
    expect(sys[0].cache_control).toBeUndefined(); // identity prefix rides inside the stable-block span
    expect(sys[1]).toEqual({ type: "text", text: "AB", cache_control: { type: "ephemeral", ttl: "1h" } });
    expect(sys[2]).toEqual({ type: "text", text: "cd" });
  });

  it("gives the tools breakpoint the 1-hour TTL only when the system prompt splits", async () => {
    const tools = [
      { name: "alpha", description: "a", parameters: { type: "object" } },
      { name: "beta", description: "b", parameters: { type: "object" } },
    ];
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "STABLE" + "TAIL", systemStablePrefixLen: 6, tools });
    await collect({ token: "sk-ant-api03-real", systemPrompt: "WHOLE", tools });
    const [split, single] = cap.calls.map((c) => c.body.tools as Array<{ cache_control?: unknown }>);
    expect(split[1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(single[1].cache_control).toEqual({ type: "ephemeral" });
  });

  it("ignores a split length that is 0 or out of range (single cached block, legacy shape)", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "WHOLE", systemStablePrefixLen: 0 });
    await collect({ token: "sk-ant-api03-real", systemPrompt: "WHOLE", systemStablePrefixLen: 5 });
    for (const call of cap.calls) {
      expect(call.body.system).toEqual([
        { type: "text", text: "WHOLE", cache_control: { type: "ephemeral" } },
      ]);
    }
  });
});

describe("streamViaAPI — conversation-history breakpoint (cacheConversation)", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  it("marks the last message's last block; string content becomes a text block", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      cacheConversation: true,
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "second" },
      ],
    });
    const msgs = cap.calls[0].body.messages as Array<{ content: unknown }>;
    // Earlier messages keep their original shape — only the LAST carries the marker.
    expect(msgs[0].content).toBe("first");
    expect(msgs[2].content).toEqual([
      { type: "text", text: "second", cache_control: { type: "ephemeral" } },
    ]);
  });

  // A tool-round prune batch changes only rows after its frontier; a second
  // breakpoint there lets the batch read everything before it back.
  it("adds a second breakpoint on the settled-history frontier, mapped across tool-result conversion", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      cacheConversation: true,
      ephemeralTailMessages: 1,
      cacheFrontierIndexes: [3], // the stubbed tool row, PRE-conversion (the system row is dropped)
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "port it" },
        { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "c1", content: "[earlier tool result elided]" },
        { role: "assistant", content: "next" },
        { role: "user", content: "[SITUATIONAL CONTEXT ...]" },
      ],
    });
    const msgs = cap.calls[0].body.messages as Array<{ content: Array<Record<string, unknown>> | string }>;
    const marked = msgs.map((m) => (Array.isArray(m.content) ? m.content.some((b) => b.cache_control) : false));
    expect(marked).toEqual([false, false, true, true, false]); // the tool_result row and the last stable row
    expect((msgs[2].content as Array<Record<string, unknown>>)[0]).toMatchObject({ type: "tool_result", cache_control: { type: "ephemeral" } });
  });

  it("puts no second breakpoint on a frontier at or past the main one", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      cacheConversation: true,
      cacheFrontierIndexes: [1],
      messages: [{ role: "user", content: "first" }, { role: "assistant", content: "reply" }],
    });
    const msgs = cap.calls[0].body.messages as Array<{ content: unknown }>;
    expect(msgs[0].content).toBe("first");
  });

  // A new message reshapes the turn before last, so its first request reads
  // only at a row the message before it marked (the earlier settled row) and
  // marks the row the next message will read at (the later). The API takes
  // four markers: the tools give theirs up, since the system prompt's marker
  // comes after the tools and caches them with it.
  const TWO_TURNS: StreamOptions["messages"] = [
    { role: "user", content: "first" },
    { role: "assistant", content: "answer one" },
    { role: "user", content: "second" },
    { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "file body" },
    { role: "assistant", content: "answer two" },
    { role: "user", content: "third" },
  ];
  const READ = [{ name: "read", description: "read a file", parameters: { type: "object" } }];
  const markers = (body: Record<string, unknown>) => {
    const blocks = (rows: unknown) => (Array.isArray(rows) ? rows : []) as Array<Record<string, unknown>>;
    const inMessages = blocks(body.messages).map((m) => blocks(m.content).some((b) => b.cache_control));
    return {
      tools: blocks(body.tools).filter((t) => t.cache_control).length,
      system: blocks(body.system).filter((b) => b.cache_control).length,
      messages: inMessages,
      total: blocks(body.tools).filter((t) => t.cache_control).length + blocks(body.system).filter((b) => b.cache_control).length
        + blocks(body.messages).reduce((n, m) => n + blocks(m.content).filter((b) => b.cache_control).length, 0),
    };
  };

  it("marks two settled rows and the end, four markers in all with the tools' given up", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ cacheConversation: true, systemPrompt: "You are the agent.", tools: READ, cacheFrontierIndexes: [1, 5], messages: TWO_TURNS });
    const m = markers(cap.calls[0].body);
    expect(m.messages).toEqual([false, true, false, false, false, true, true]);
    expect(m).toMatchObject({ tools: 0, system: 1, total: 4 });
  });

  it("keeps the tools' marker with one settled row", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ cacheConversation: true, systemPrompt: "You are the agent.", tools: READ, cacheFrontierIndexes: [5], messages: TWO_TURNS });
    expect(markers(cap.calls[0].body)).toMatchObject({ tools: 1, system: 1, total: 4 });
  });

  it("marks the last two of three settled rows", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ cacheConversation: true, systemPrompt: "You are the agent.", tools: READ, cacheFrontierIndexes: [1, 3, 5], messages: TWO_TURNS });
    // Row 3 is the assistant's tool call; row 4, its result, converts to the next message.
    expect(markers(cap.calls[0].body).messages).toEqual([false, false, false, true, false, true, true]);
  });

  it("does not touch messages when the flag is off", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ messages: [{ role: "user", content: "hi" }] });
    expect(cap.calls[0].body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  // The situational-awareness digest is rebuilt every turn; marking IT would
  // put volatile bytes inside the cached block and the prefix could never hit.
  it("places the breakpoint BENEATH an ephemeral tail, not on the volatile last row", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      cacheConversation: true,
      ephemeralTailMessages: 1,
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "[SITUATIONAL CONTEXT ...]" },
      ],
    });
    const msgs = cap.calls[0].body.messages as Array<{ content: unknown }>;
    expect(msgs[1].content).toEqual([
      { type: "text", text: "reply", cache_control: { type: "ephemeral" } },
    ]);
    // The volatile row rides UNCACHED at the tail — and still reaches the model.
    expect(msgs[2].content).toBe("[SITUATIONAL CONTEXT ...]");
    expect(msgs[0].content).toBe("first");
  });

  it("tail count 0 is identical to omitting it (unchanged behavior)", async () => {
    const cap = stubFetchCapturing(done);
    const messages = [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "reply" },
    ];
    await collect({ cacheConversation: true, ephemeralTailMessages: 0, messages });
    await collect({ cacheConversation: true, messages });
    expect(cap.calls[0].body.messages).toEqual(cap.calls[1].body.messages);
    expect((cap.calls[0].body.messages as Array<{ content: unknown }>)[1].content).toEqual([
      { type: "text", text: "reply", cache_control: { type: "ephemeral" } },
    ]);
  });

  // A tail that covers the whole conversation leaves no stable row to mark.
  // The old clamp put the breakpoint at index 0 — ON the row the caller just
  // declared volatile — which is precisely the write-every-turn / read-never
  // failure this field exists to prevent. No marker is the honest answer.
  it("emits NO marker when the declared tail would swallow the whole conversation", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      cacheConversation: true,
      ephemeralTailMessages: 5,
      messages: [{ role: "user", content: "only" }],
    });
    const msgs = cap.calls[0].body.messages as Array<{ content: unknown }>;
    expect(msgs[0].content).toBe("only");
    expect(JSON.stringify(msgs)).not.toContain("cache_control");
  });
});

// Voice asks for the SHORT PATH declaratively (`effort: "low"`) and the client
// resolves it into whatever lever the resolved model has. Every case below
// asserts `body.thinking` as well as `body.output_config` — checking only the
// effort field is what let a 400 through: dropping `disableThinking` on a
// model with no effort dial silently fell into the LEGACY arm
// (thinking:{enabled,budget_tokens:3000}), and budget_tokens >= max_tokens is
// a documented 400.
describe("streamViaAPI — short-path effort resolution", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);

  const voiceTools = [{ name: "voice_visual", description: "show", parameters: { type: "object" } }];
  // A short-path turn with an explicit output cap (the shape voice used before
  // it took the typed turn's settings) and the configured temperature.
  const VOICE_MAX_TOKENS = 4096;
  const VOICE_TEMPERATURE = 0.7;

  // ── The model voice ACTUALLY runs on ───────────────────────────────────
  // Driven through the real resolver, not a hardcoded id: with `voiceModel`
  // unset, every user lands on the provider's talker. If that ever changes,
  // this fails loudly.
  const defaultVoiceModel = resolveVoiceModel("anthropic", "claude-opus-5", () => undefined);

  it("the default voice model is the talker, a model with an effort dial", () => {
    // Sonnet 5.5, measured on real voice turns (providers/registry.ts talkerModel).
    // It was Haiku 4.5, which has none; the cases below cover both shapes.
    expect(defaultVoiceModel).toBe("claude-sonnet-5-5");
  });

  // BASE-EQUALITY PROOF, every non-adaptive model a voice turn can resolve to:
  // the new declarative `effort: "low"` must produce a byte-identical request
  // to the old `disableThinking: true` — which IS the pre-change voice shape.
  // claude-opus-4-5 is here because it is the one model with an effort dial but
  // no adaptive arm; before the predicate was aligned it silently produced
  // thinking:{enabled,budget_tokens:3000} + output_config at max_tokens 600.
  it.each(["claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5"])(
    "%s: effort low is byte-identical to the old disableThinking body",
    async (model) => {
      const cap = stubFetchCapturing(done);
      const voiceTurn = {
        model, tools: voiceTools,
        maxTokens: VOICE_MAX_TOKENS, temperature: VOICE_TEMPERATURE,
      };
      await collect({ ...voiceTurn, effort: "low" });
      await collect({ ...voiceTurn, disableThinking: true });
      expect(cap.calls[0].body).toEqual(cap.calls[1].body);
      expect(JSON.stringify(cap.calls[0].body)).not.toContain("budget_tokens");
      expect(cap.calls[0].body.temperature).toBe(VOICE_TEMPERATURE);
    },
  );

  // EXHAUSTIVE INVARIANT over the whole Anthropic model list (not a sample):
  // the legacy enabled+budget_tokens arm must NEVER carry an effort field.
  // `budget_tokens` already owns depth on that arm, `output_config` has no
  // defined interaction with it, and this is the exact shape that 400'd voice.
  it("no model reaches the legacy thinking arm carrying an effort field", async () => {
    const models = [...PROVIDERS.anthropic.models, "claude-fable-5", "claude-mythos-5"];
    const levels = ["low", "medium", "high", "xhigh", "max"] as const;
    const cap = stubFetchCapturing(done);
    for (const model of models) {
      for (const effort of levels) {
        await collect({ model, effort, maxTokens: VOICE_MAX_TOKENS });
      }
    }
    expect(cap.calls).toHaveLength(models.length * levels.length);
    for (const call of cap.calls) {
      const thinking = call.body.thinking as { type?: string } | undefined;
      if (thinking?.type === "enabled") {
        expect("output_config" in call.body).toBe(false);
      }
    }
  });

  // The pairing that actually 400s — enabled thinking whose budget exceeds the
  // turn's max_tokens — must never be built for the SHORT-PATH intent, on any
  // model. This is the invariant voice depends on: `effort: "low"` at the
  // then-600 voice cap is the exact request that was 400ing.
  //
  // Scope note, deliberately not silently widened: `medium`+ on a legacy model
  // at max_tokens < 3000 DOES still build budget_tokens 3000, because the
  // legacy arm's fixed budget predates this work and no caller sends that
  // combination. That is a pre-existing sharp edge, not one this change
  // introduces, and fixing it is a separate chunk.
  it("low-effort short path never builds budget_tokens >= max_tokens, on any model", async () => {
    const models = [...PROVIDERS.anthropic.models, "claude-fable-5", "claude-mythos-5"];
    const cap = stubFetchCapturing(done);
    for (const model of models) {
      await collect({ model, effort: "low", maxTokens: VOICE_MAX_TOKENS });
    }
    expect(cap.calls).toHaveLength(models.length);
    for (const call of cap.calls) {
      const thinking = call.body.thinking as { type?: string; budget_tokens?: number } | undefined;
      expect(thinking?.type).not.toBe("enabled");
      expect(JSON.stringify(call.body)).not.toContain("budget_tokens");
    }
  });

  // ...and that shared shape is the one the API accepts at the voice cap.
  it("default voice config: adaptive thinking at the asked effort, no budget_tokens, output cap kept", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      model: defaultVoiceModel, tools: voiceTools, effort: "low",
      maxTokens: VOICE_MAX_TOKENS, temperature: VOICE_TEMPERATURE, spokenReply: true,
    });
    const { body } = cap.calls[0];
    // A spoken reply never asks for the model's notes as text: they would be
    // read aloud (thinking-display.test.ts).
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.output_config).toEqual({ effort: "low" });
    expect(JSON.stringify(body)).not.toContain('"disabled"');
    // The regression that made this chunk ship-blocking: budget_tokens 3000
    // against the then-600 max_tokens was a 400 on every spoken turn.
    expect(JSON.stringify(body)).not.toContain("budget_tokens");
    expect(body.max_tokens).toBe(VOICE_MAX_TOKENS);
    // An adaptive model refuses a set temperature ("deprecated for this model",
    // a 400), so the client leaves it out (stream-api.ts).
    expect("temperature" in body).toBe(false);
  });

  // ── The model voice runs on once voiceModel can be pinned ──────────────
  it.each(["claude-opus-5", "claude-sonnet-5", "claude-opus-4-8"])(
    "pinned %s: adaptive thinking + low effort, and NO disabled block",
    async (model) => {
      const cap = stubFetchCapturing(done);
      await collect({ model, effort: "low", tools: voiceTools, maxTokens: VOICE_MAX_TOKENS });
      const { body } = cap.calls[0];
      expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
      expect(body.output_config).toEqual({ effort: "low" });
      expect(JSON.stringify(body)).not.toContain('"disabled"');
      expect(JSON.stringify(body)).not.toContain("budget_tokens");
      expect(body.tools).toBeDefined();
    },
  );

  it("nests effort under output_config — never as a top-level field", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", effort: "low" });
    const { body } = cap.calls[0];
    expect("effort" in body).toBe(false);
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("omits output_config and keeps adaptive when no effort is requested", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5" });
    const { body } = cap.calls[0];
    expect("output_config" in body).toBe(false);
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
  });

  // A level with no faithful expression must leave thinking UNTOUCHED — not
  // silently reroute onto the thinking-off lever, and not 400.
  it.each(["medium", "high", "xhigh", "max"] as const)(
    "haiku 4.5: %s effort is dropped and thinking behavior is unchanged",
    async (effort) => {
      const cap = stubFetchCapturing(done);
      await collect({ model: "claude-haiku-4-5", effort, maxTokens: 16_000 });
      const { body } = cap.calls[0];
      expect("output_config" in body).toBe(false);
      expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 3000 });
    },
  );

  it("omits an xhigh the 4.6 generation cannot take, but sends one it can", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-sonnet-4-6", effort: "xhigh" });
    expect("output_config" in cap.calls[0].body).toBe(false);
    expect(cap.calls[0].body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    await collect({ model: "claude-sonnet-4-6", effort: "max" });
    expect(cap.calls[1].body.output_config).toEqual({ effort: "max" });
  });

  // Opus 5 ONLY — "disabled returns 400 when effort is xhigh or max".
  it("opus-5: drops effort above the disabled-thinking ceiling instead of 400ing", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", effort: "xhigh", disableThinking: true });
    const { body } = cap.calls[0];
    expect(body.thinking).toEqual({ type: "disabled" });
    expect("output_config" in body).toBe(false);
  });

  // The migration guide: "Opus 4.8 accepts that combination."
  it.each(["claude-sonnet-5", "claude-opus-4-7", "claude-opus-4-8"])(
    "%s: keeps xhigh alongside a disabled block — no ceiling on this model",
    async (model) => {
      const cap = stubFetchCapturing(done);
      await collect({ model, effort: "xhigh", disableThinking: true });
      const { body } = cap.calls[0];
      expect(body.thinking).toEqual({ type: "disabled" });
      expect(body.output_config).toEqual({ effort: "xhigh" });
    },
  );

  it("keeps a legal disabled + low-effort pair on the wire", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", effort: "low", disableThinking: true });
    const { body } = cap.calls[0];
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body.output_config).toEqual({ effort: "low" });
  });

  it("warns once per model+level when an effort cannot be expressed", async () => {
    const warnings: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      stubFetchCapturing(done);
      // An id the exhaustive loops above cannot reach: the warn set is
      // once-per-process, so any registry model+level pair is already spent.
      await collect({ model: "some-unknown-model", effort: "medium" });
      await collect({ model: "some-unknown-model", effort: "medium" });
      expect(warnings.filter(w => w.includes('effort "medium" cannot be expressed on some-unknown-model'))).toHaveLength(1);
    } finally {
      errSpy.mockRestore();
    }
  });

  // A low-effort request the model honors via thinking-omission lost nothing,
  // so it must not warn — that would train the operator to ignore the channel.
  it("does not warn when low effort is expressed by omitting thinking", async () => {
    const warnings: string[] = [];
    const errSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    try {
      stubFetchCapturing(done);
      await collect({ model: "claude-haiku-4-5", effort: "low", maxTokens: 600 });
      expect(warnings.filter(w => w.includes("output_config.effort"))).toHaveLength(0);
    } finally {
      errSpy.mockRestore();
    }
  });

  // Regression pin for the classifier lane: it sends disableThinking and NO
  // effort, and F13's per-model off-shape must stay byte-identical to what it
  // was before effort existed.
  it("classifier lane (disableThinking, no effort) is unchanged by effort support", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", disableThinking: true, temperature: 0 });
    const { body } = cap.calls[0];
    expect(body.thinking).toEqual({ type: "disabled" });
    expect("output_config" in body).toBe(false);
    expect("temperature" in body).toBe(false);
    await collect({ model: "claude-sonnet-4-5", disableThinking: true, temperature: 0 });
    const legacy = cap.calls[1].body;
    expect("thinking" in legacy).toBe(false);
    expect("output_config" in legacy).toBe(false);
    expect(legacy.temperature).toBe(0);
  });
});

/**
 * A subscription token the API rejects with 401 is refreshed and the request
 * sent ONCE more; failing that, the user reads a sign-in message, not the
 * raw wire JSON. See auth/anthropic-rejected-token.test.ts for the resolver's
 * half of this contract.
 */
describe("401 on the direct-OAuth path", () => {
  const OK = sse([
    { type: "message_start", message: { usage: { input_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]);
  const REJECTED = JSON.stringify({ type: "error", error: { type: "authentication_error", message: "Invalid bearer token" }, request_id: "req_x" });

  afterEach(() => vi.doUnmock("../auth/anthropic.js"));

  it("refreshes and retries once, and the retry carries the NEW token", async () => {
    vi.doMock("../auth/anthropic.js", () => ({ getAnthropicDirectToken: async (o?: { rejected?: string }) => (o?.rejected === "dead" ? "fresh" : "dead") }));
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>)["Authorization"] ?? (init.headers as Record<string, string>)["authorization"] ?? "";
      seen.push(auth);
      return auth.includes("fresh") ? new Response(OK, { status: 200 }) : new Response(REJECTED, { status: 401 });
    }));
    const events = await collect({ token: "direct-oauth:dead" });
    expect(seen).toHaveLength(2);
    expect(seen[0]).toContain("dead");
    expect(seen[1]).toContain("fresh");
    expect(events.some(e => e.type === "text"), "the retried request must stream normally").toBe(true);
    expect(events.some(e => e.type === "error")).toBe(false);
  });

  it("with nothing to refresh, tells the user to sign in again — once, no loop", async () => {
    vi.doMock("../auth/anthropic.js", () => ({ getAnthropicDirectToken: async () => null }));
    const fetchMock = vi.fn(async () => new Response(REJECTED, { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const events = await collect({ token: "direct-oauth:dead" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const err = events.find(e => e.type === "error") as { error: string } | undefined;
    expect(err?.error).toContain("Sign in with Claude subscription");
    expect(err?.error).not.toContain("authentication_error");
  });

  it("an API-key 401 is untouched — no refresh, the plain error as before", async () => {
    const resolver = vi.fn(async () => "should-not-be-called");
    vi.doMock("../auth/anthropic.js", () => ({ getAnthropicDirectToken: resolver }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(REJECTED, { status: 401 })));
    const events = await collect({ token: "sk-ant-api03-test" });
    expect(resolver).not.toHaveBeenCalled();
    const err = events.find(e => e.type === "error") as { error: string } | undefined;
    expect(err?.error).toMatch(/^Anthropic 401/);
  });
});

// Anthropic takes a forced tool_choice only with thinking off. Sending both was
// a 400 that ended the turn ("tool_choice: type \"tool\" and \"any\" are not
// supported for this model", Opus 5.5, 2026-10-23).
describe("streamViaAPI — a forced tool and thinking never go out together", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "x" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);
  const tools = [{ name: "build_plan_resume", description: "resume", parameters: { type: "object", properties: {} } }];

  it("a model that can turn thinking off: forces the tool and sends thinking disabled", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", tools, forcedToolName: "build_plan_resume" } as Partial<StreamOptions>);
    expect(cap.calls[0].body.tool_choice).toEqual({ type: "tool", name: "build_plan_resume" });
    expect(cap.calls[0].body.thinking).toEqual({ type: "disabled" });
  });

  it("a model whose thinking is always on: drops the force and keeps thinking", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5-5", tools, forcedToolName: "build_plan_resume", toolChoice: "required" } as Partial<StreamOptions>);
    expect(cap.calls[0].body.tool_choice).toBeUndefined();
    expect((cap.calls[0].body.thinking as { type: string }).type).toBe("adaptive");
  });

  it("an unforced turn keeps thinking on", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ model: "claude-opus-5", tools } as Partial<StreamOptions>);
    expect(cap.calls[0].body.tool_choice).toBeUndefined();
    expect((cap.calls[0].body.thinking as { type: string }).type).toBe("adaptive");
  });
});

// A spoken turn is a new request every time, with a new per-turn tail on its
// system prompt (recalled memory, the clock). In front of the conversation,
// that tail kept the whole thread from ever being read from cache.
describe("streamViaAPI: the system prompt's per-turn tail at the end of the conversation (systemTailInMessages)", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);
  const STABLE = "STABLE-PART";
  const turn = (tail: string, messages: Array<{ role: "user" | "assistant"; content: string }>) => ({
    token: "sk-ant-api03-real",
    systemPrompt: STABLE + tail,
    systemStablePrefixLen: STABLE.length,
    systemTailInMessages: true,
    cacheConversation: true,
    messages,
  });
  type Wire = { system: unknown[]; messages: Array<{ role: string; content: unknown }> };

  it("sends only the stable block as system, and the tail as the last text of the user's row", async () => {
    const cap = stubFetchCapturing(done);
    await collect(turn("<memory>one</memory>", [
      { role: "user", content: "first" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "second" },
    ]));
    const body = cap.calls[0].body as unknown as Wire;
    expect(body.system).toEqual([{ type: "text", text: STABLE, cache_control: { type: "ephemeral", ttl: "1h" } }]);
    const last = body.messages[2].content as Array<{ type: string; text: string }>;
    expect(last[0]).toEqual({ type: "text", text: "second" });
    expect(last[1].text.endsWith("<memory>one</memory>")).toBe(true);
    expect(last[1].text.startsWith("[From the app, not from the user")).toBe(true);
    // The breakpoint sits beneath the row the tail landed on.
    expect(body.messages[1].content).toEqual([{ type: "text", text: "reply", cache_control: { type: "ephemeral" } }]);
  });

  it("the next turn's request repeats everything up to this turn's breakpoint, byte for byte", async () => {
    const cap = stubFetchCapturing(done);
    const history = [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "reply" },
    ];
    await collect(turn("<memory>one</memory>", [...history, { role: "user", content: "second" }]));
    await collect(turn("<memory>two, different</memory>", [
      ...history,
      { role: "user", content: "second" },
      { role: "assistant", content: "second reply" },
      { role: "user", content: "third" },
    ]));
    const [a, b] = cap.calls.map((c) => c.body as unknown as Wire);
    const plain = (m: { content: unknown }) => JSON.stringify(m).replace(/,"cache_control":\{[^}]*\}/g, "");
    // Turn 1 cached [system, first, reply]; turn 2 sends those same bytes first.
    expect(JSON.stringify(b.system)).toBe(JSON.stringify(a.system));
    expect(b.messages.slice(0, 2).map(plain)).toEqual(a.messages.slice(0, 2).map(plain));
    // And the row turn 1's tail rode on is, in turn 2, just what the user said.
    expect(b.messages[2].content).toBe("second");
  });

  it("joins a tool-result row too, after its results", async () => {
    const cap = stubFetchCapturing(done);
    await collect({
      ...turn("<memory>one</memory>", []),
      messages: [
        { role: "user", content: "look it up" },
        { role: "assistant", content: null, tool_calls: [{ id: "toolu_1", type: "function", function: { name: "web_search", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "toolu_1", content: "found" },
      ],
    } as Parameters<typeof collect>[0]);
    const body = cap.calls[0].body as unknown as Wire;
    const last = body.messages[body.messages.length - 1];
    const blocks = last.content as Array<{ type: string; text?: string }>;
    expect(last.role).toBe("user");
    expect(blocks[0].type).toBe("tool_result");
    expect(blocks[blocks.length - 1].text?.endsWith("<memory>one</memory>")).toBe(true);
  });

  it("without a split point the prompt is sent as before, whole, in system", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", systemPrompt: "ONE-BLOCK", systemTailInMessages: true, messages: [{ role: "user", content: "hi" }] });
    const body = cap.calls[0].body as unknown as Wire;
    expect(body.system).toEqual([{ type: "text", text: "ONE-BLOCK", cache_control: { type: "ephemeral" } }]);
    expect(body.messages[0].content).toBe("hi");
  });
});

describe("streamViaAPI — cache lifetime: an hour on the subscription", () => {
  const done = sse([
    { type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
    { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
  ]);
  const OAUTH = "direct-oauth:sk-ant-oat-fake";
  const tools = [
    { name: "alpha", description: "a", parameters: { type: "object" } },
    { name: "beta", description: "b", parameters: { type: "object" } },
  ];
  const conversation = {
    cacheConversation: true,
    messages: [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "reply" },
      { role: "user" as const, content: "second" },
    ],
  };

  /** Every cache_control in wire order: tools, then system, then messages. */
  function markers(body: Record<string, unknown>): Array<{ type: string; ttl?: string }> {
    const found: Array<{ type: string; ttl?: string }> = [];
    const visit = (block: unknown) => {
      const cc = (block as { cache_control?: { type: string; ttl?: string } }).cache_control;
      if (cc) found.push(cc);
    };
    for (const t of (body.tools as unknown[] | undefined) ?? []) visit(t);
    for (const s of (body.system as unknown[] | undefined) ?? []) visit(s);
    for (const m of body.messages as Array<{ content: unknown }>) {
      if (Array.isArray(m.content)) m.content.forEach(visit);
    }
    return found;
  }

  it("marks the conversation, and everything before it, for an hour", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: OAUTH, model: "claude-opus-5-5", systemPrompt: "WHOLE", tools, ...conversation });
    const found = markers(cap.calls[0].body);
    expect(found.length).toBeGreaterThanOrEqual(3); // tools, system, conversation
    for (const m of found) expect(m).toEqual({ type: "ephemeral", ttl: "1h" });
  });

  it("keeps the 5-minute default for the conversation on an API key", async () => {
    const cap = stubFetchCapturing(done);
    await collect({ token: "sk-ant-api03-real", model: "claude-opus-5-5", systemPrompt: "WHOLE", tools, ...conversation });
    const msgs = cap.calls[0].body.messages as Array<{ content: unknown }>;
    expect(msgs[2].content).toEqual([{ type: "text", text: "second", cache_control: { type: "ephemeral" } }]);
  });

  it("never puts an hour-long marker after a 5-minute one, which the API refuses", async () => {
    const cap = stubFetchCapturing(done);
    for (const token of [OAUTH, "sk-ant-api03-real"]) {
      for (const split of [{ systemPrompt: "STABLE" + "TAIL", systemStablePrefixLen: 6 }, { systemPrompt: "WHOLE" }, { systemPrompt: "" }]) {
        for (const withConversation of [true, false]) {
          await collect({ token, model: "claude-opus-5-5", tools, ...split, ...conversation, cacheConversation: withConversation });
        }
      }
    }
    for (const call of cap.calls) {
      const ttls = markers(call.body).map((m) => m.ttl ?? "5m");
      const firstShort = ttls.indexOf("5m");
      if (firstShort >= 0) expect(ttls.slice(firstShort)).not.toContain("1h");
    }
  });
});

describe("streamViaAPI — the connect timeout covers the wait for headers, never the reply", () => {
  // The client gives the headers 60 s (its connectTimeout call; not exported).
  // A reply here streams for 120 s, twice that. It sends something every 30 s,
  // so no pause in it is anywhere near as long as the timeout.
  const PAUSE_MS = 30_000;

  const textDelta = (text: string) => ({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });

  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  /** A server that answers with headers at once and a body the test writes.
   *  An aborted request errors the body, as fetch does, and hears no more. */
  function stubStreamingFetch(): { send: (...events: Array<Record<string, unknown>>) => void; end: () => void } {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let aborted = false;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => { aborted = true; controller.error(signal.reason); }, { once: true });
      return new Response(stream, { status: 200 });
    }));
    return {
      send: (...events) => { if (!aborted) controller.enqueue(encoder.encode(sse(events))); },
      end: () => { if (!aborted) controller.close(); },
    };
  }

  it("delivers the whole of a reply that streams for longer than the timeout", async () => {
    const server = stubStreamingFetch();
    const reply = collect();
    server.send(
      { type: "message_start", message: { usage: { input_tokens: 5 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      textDelta("first "),
    );
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(PAUSE_MS);
      server.send({ type: "ping" });
    }
    await vi.advanceTimersByTimeAsync(PAUSE_MS);
    server.send(
      textDelta("last"),
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
      { type: "message_stop" },
    );
    server.end();

    const events = await reply;
    expect(events.filter((e) => e.type === "error")).toEqual([]);
    expect(events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("")).toBe("first last");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 7 } });
  });

  it("gives up with the connect-timeout error when the headers never arrive", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    })));
    let settled = false;
    const reply = collect().finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(true);
    expect(await reply).toEqual([expect.objectContaining({ type: "error", error: expect.stringContaining("Anthropic connect timeout (60s)") })]);
  });
});
