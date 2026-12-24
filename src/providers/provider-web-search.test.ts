// Every provider searches on its own provider's search when it has one, and on
// LAX's web_search when it has none or web access is strict. Each provider is
// listed with the lanes it is reached by, so a new provider fails this test
// until it is placed (AGENTS.md: a model-path change lands for every provider).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-provider-search-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

const { PROVIDER_IDS } = await import("./provider-ids.js");
const search = await import("./provider-web-search.js");
const { claudeSearchPlan, CLAUDE_SEARCH_TOOL } = await import("../anthropic-client/server-side-search.js");
const { streamViaAPI } = await import("../anthropic-client/stream-api.js");
const { wrapDirectOAuthToken } = await import("../anthropic-client/oauth-direct.js");
const { newSseState, sseEvents } = await import("../anthropic-client/stream-events.js");
const { buildRequestBody, OPENAI_SEARCH_TOOL } = await import("../codex-client/request.js");
const { createCodexStreamState, processCodexEvent } = await import("../codex-client/stream-parse.js");
const { isExternalIngestingTool } = await import("../data-lineage/external.js");
const { keyStr } = await import("../anthropic-client/warm-pool/types.js");
const { searchesOnXai } = await import("./adapters/xai-responses.js");
const { openaiHttpAdapter } = await import("./adapters/openai-http.js");

type Lane = import("./provider-web-search.js").SearchLane;

/** The lanes each provider is reached by. */
const LANES_OF: Record<(typeof PROVIDER_IDS)[number], Lane[]> = {
  anthropic: ["claude-cli", "claude-api"],
  "anthropic-api": ["claude-api"],
  codex: ["codex"],
  gemini: ["gemini"],
  openai: ["openai-compatible"],
  xai: ["xai"],
  cerebras: ["openai-compatible"],
  "ollama-cloud": ["ollama"],
  local: ["openai-compatible", "ollama"],
  custom: ["openai-compatible"],
};

const fn = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const TOOLS = [fn("web_search"), fn("read_file")];
const NAMES = TOOLS.map((t) => t.name);

function webAccess(mode: "strict" | "permissive"): void {
  writeFileSync(join(dataDir, "security.json"), JSON.stringify({ egressMode: mode }));
}

afterEach(() => { webAccess("permissive"); vi.unstubAllGlobals(); });
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("which search each provider uses", () => {
  it("places every provider, and every lane says how it searches", () => {
    expect(Object.keys(LANES_OF).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const lane of Object.keys(search.SEARCH_BY_LANE) as Lane[]) {
      const how = search.SEARCH_BY_LANE[lane];
      expect("provider" in how ? how.provider : how.lax, lane).toMatch(/\w{8,}/);
    }
  });

  it("a lane with a provider search uses it only when the turn offers search and web access is not strict", () => {
    webAccess("permissive");
    for (const lane of Object.keys(search.SEARCH_BY_LANE) as Lane[]) {
      const has = "provider" in search.SEARCH_BY_LANE[lane];
      expect(search.searchesOnProvider(lane, NAMES), lane).toBe(has);
      expect(search.searchesOnProvider(lane, ["read_file"]), `${lane} without search`).toBe(false);
    }
    webAccess("strict");
    for (const lane of Object.keys(search.SEARCH_BY_LANE) as Lane[]) {
      expect(search.searchesOnProvider(lane, NAMES), `${lane} in strict web access`).toBe(false);
    }
  });

  it("a provider's search is recorded as web content taken in", () => {
    expect(isExternalIngestingTool(search.PROVIDER_SEARCH_TOOL)).toBe(true);
  });
});

describe("Claude", () => {
  it("API: sends Claude's search in web_search's place, and LAX's in strict web access", () => {
    expect(claudeSearchPlan(TOOLS)).toEqual({ tools: [fn("read_file")], providerSearch: true });
    expect(CLAUDE_SEARCH_TOOL).toMatchObject({ name: "web_search", type: "web_search_20250305" });
    webAccess("strict");
    expect(claudeSearchPlan(TOOLS)).toEqual({ tools: TOOLS, providerSearch: false });
  });

  it.each([
    ["an API key", "sk-ant-api03-test"],
    ["the subscription sign-in", wrapDirectOAuthToken("made-up")],
  ])("API: the request sent on %s carries Claude's search, LAX's in strict web access, and neither when the turn offers none", async (_lane, token) => {
    const reply = [
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "message_delta", usage: { output_tokens: 1 }, delta: { stop_reason: "end_turn" } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    type SentTool = { name: string; type?: string; input_schema?: unknown };
    const sentTools = async (tools: typeof TOOLS): Promise<SentTool[]> => {
      const bodies: Array<{ tools: SentTool[] }> = [];
      vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
        bodies.push(JSON.parse(init.body));
        return new Response(reply, { status: 200 });
      }));
      const events = [];
      for await (const e of streamViaAPI({ token, model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }], systemPrompt: "sys", tools })) events.push(e);
      expect(events.at(-1)?.type).toBe("done");
      expect(bodies).toHaveLength(1);
      return bodies[0].tools;
    };
    const laxTool = (name: string) => expect.objectContaining({ name, input_schema: fn(name).parameters });

    webAccess("permissive");
    const open = await sentTools(TOOLS);
    expect(open).toHaveLength(2);
    expect(open).toContainEqual(laxTool("read_file"));
    expect(open.filter((t) => t.name === "web_search")).toEqual([CLAUDE_SEARCH_TOOL]);
    expect(await sentTools([fn("read_file")])).toEqual([laxTool("read_file")]);

    webAccess("strict");
    const strict = await sentTools(TOOLS);
    expect(strict).toEqual([laxTool("web_search"), laxTool("read_file")]);
    expect(strict.some((t) => t.type === CLAUDE_SEARCH_TOOL.type)).toBe(false);
  });

  it("API: Claude's search streams as the provider's search running, never as a tool call for LAX", () => {
    const s = newSseState();
    const frames = [
      { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search" } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"query\":\"node\"}" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: "srvtoolu_1", content: [] } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "26.14.0" } },
      { type: "content_block_stop", index: 2 },
    ];
    const events = frames.flatMap((f) => [...sseEvents(f, s, (n) => n)]);
    expect(events.filter((e) => e.type === "tool_call" || e.type === "tool_input")).toEqual([]);
    expect(events.filter((e) => e.type === "mcp_activity")).toEqual([{ type: "mcp_activity", name: "WebSearch", arguments: "{\"query\":\"node\"}" }]);
    expect(s.responseText).toBe("26.14.0");
  });

  it("CLI: a process that may search on Claude's search is a different warm process from one that may not", () => {
    const key = { model: "m", permissionMode: "bypassPermissions" as const, sessionId: "s" };
    expect(keyStr({ ...key, providerSearch: true })).not.toBe(keyStr({ ...key, providerSearch: false }));
  });
});

describe("ChatGPT sign-in (codex)", () => {
  const body = () => buildRequestBody({ model: "gpt-6.2", systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: TOOLS.map((t) => ({ type: "function" as const, ...t })) });
  const sent = (b: Record<string, unknown>) => (b.tools as Array<{ type: string; name?: string }>).map((t) => t.name ?? t.type);

  it("sends OpenAI's search in web_search's place, and LAX's in strict web access", () => {
    expect(sent(body())).toEqual(["read_file", "web_search"]);
    expect((body().tools as unknown[]).at(-1)).toEqual(OPENAI_SEARCH_TOOL);
    webAccess("strict");
    expect((body().tools as unknown[]).every((t) => (t as { type: string }).type === "function")).toBe(true);
    expect(sent(body())).toContain("web_search");
  });

  it("reports OpenAI's search once it has run, never as a tool call for LAX", async () => {
    const out = [];
    for await (const y of processCodexEvent({ type: "response.output_item.done", item: { type: "web_search_call", action: { type: "search", query: "node" } } } as never, createCodexStreamState(), "gpt-6.2")) out.push(y);
    expect(out).toEqual([{ type: "provider_search", arguments: JSON.stringify({ type: "search", query: "node" }) }]);
  });
});

describe("Grok (xAI)", () => {
  const XAI = "https://api.x.ai/v1";
  const req = (over: Record<string, unknown> = {}) => ({ apiKey: "tok", baseURL: XAI, model: "grok-4.7", systemPrompt: "sys", messages: [{ role: "user" as const, content: "hi" }], tools: TOOLS, sessionId: "s1", ...over });

  it("a searching step goes to xAI's Responses API; another endpoint, a turn without search, or strict web access does not", () => {
    expect(searchesOnXai(req() as never)).toBe(true);
    expect(searchesOnXai(req({ baseURL: "https://api.openai.com/v1" }) as never)).toBe(false);
    expect(searchesOnXai(req({ tools: [fn("read_file")] }) as never)).toBe(false);
    webAccess("strict");
    expect(searchesOnXai(req() as never)).toBe(false);
  });

  it("sends Grok's search in web_search's place over /v1/responses, and reads its search and tool call back", async () => {
    const sse = [
      { type: "response.output_item.done", item: { type: "web_search_call", action: { type: "search", query: "node" } } },
      { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file" } },
      { type: "response.function_call_arguments.done", item_id: "fc_1", arguments: "{}" },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    const calls: Array<{ url: string; init: { body: string; headers: Record<string, string> } }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string; headers: Record<string, string> }) => {
      calls.push({ url, init });
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    const chunks = [];
    for await (const c of openaiHttpAdapter.stream(req() as never)) chunks.push(c);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.x.ai/v1/responses");
    expect(calls[0].init.headers.Authorization).toBe("Bearer tok");
    expect(calls[0].init.headers["x-grok-conv-id"]).toMatch(/^[0-9a-f]{32}$/);
    const body = JSON.parse(calls[0].init.body);
    expect(body.tools.map((t: { name?: string; type: string }) => t.name ?? t.type)).toEqual(["read_file", "web_search"]);
    expect(body.instructions).toBe("sys");
    expect(chunks).toContainEqual({ type: "mcp_activity", toolName: "WebSearch", arguments: JSON.stringify({ type: "search", query: "node" }) });
    expect(chunks.some((c) => c.type === "tool_call" && c.name === "read_file")).toBe(true);
  });

  it("a model that takes no reasoning settings gets none on the Responses API either", async () => {
    let body: Record<string, unknown> = {};
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      body = JSON.parse(init.body);
      return new Response("data: " + JSON.stringify({ type: "response.completed", response: { status: "completed", output: [] } }) + "\n\n", { status: 200 });
    }));
    for await (const _ of openaiHttpAdapter.stream(req({ model: "grok-4.20-0309-non-reasoning" }) as never)) { /* drain */ }
    expect(body.reasoning).toBeUndefined();
    expect(body.include).toBeUndefined();
  });
});

// Gemini's lane is checked inside the sealed loop module it lives in:
// canonical-loop/adapters/gemini-provider-search.test.ts.
