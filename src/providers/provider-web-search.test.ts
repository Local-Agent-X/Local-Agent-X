// Every provider searches on its own provider's search when it has one, and on
// LAX's web_search when it has none or web access is strict. Each provider is
// listed with the lanes it is reached by, so a new provider fails this test
// until it is placed (AGENTS.md: a model-path change lands for every provider).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-provider-search-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;

const { PROVIDER_IDS } = await import("./provider-ids.js");
const search = await import("./provider-web-search.js");
const { claudeSearchPlan, CLAUDE_SEARCH_TOOL } = await import("../anthropic-client/server-side-search.js");
const { newSseState, sseEvents } = await import("../anthropic-client/stream-events.js");
const { buildRequestBody, OPENAI_SEARCH_TOOL } = await import("../codex-client/request.js");
const { createCodexStreamState, processCodexEvent } = await import("../codex-client/stream-parse.js");
const { isExternalIngestingTool } = await import("../data-lineage/external.js");
const { keyStr } = await import("../anthropic-client/warm-pool/types.js");

type Lane = import("./provider-web-search.js").SearchLane;

/** The lanes each provider is reached by. */
const LANES_OF: Record<(typeof PROVIDER_IDS)[number], Lane[]> = {
  anthropic: ["claude-cli", "claude-api"],
  "anthropic-api": ["claude-api"],
  codex: ["codex"],
  gemini: ["gemini"],
  openai: ["openai-compatible"],
  xai: ["openai-compatible"],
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

afterEach(() => webAccess("permissive"));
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

// Gemini's lane is checked inside the sealed loop module it lives in:
// canonical-loop/adapters/gemini-provider-search.test.ts.
