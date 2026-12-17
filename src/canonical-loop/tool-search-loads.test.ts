// A tool_search result loads its tools on every provider.
//
// Each reader gets the result as the model got it: tool_search's output
// through renderToolResultForModel. From 2026-12-14 the tool set metadata,
// the renderer put its "[ok]" header in front of the list, and every reader
// parsed no names: nothing loaded on any provider, and a model told "loaded"
// searched again until the loop guard ended the turn (computer-use baseline,
// 2026-12-17). So the result here is the real tool's, rendered, never a
// hand-written list, and every provider is listed with the reader that acts on
// its load: a new provider fails until it is added.
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { ToolDefinition } from "../types.js";
import { PROVIDERS } from "../providers/registry.js";
import { UnifiedToolRegistry } from "../tools/registry.js";
import { createToolSearchTool } from "../tools/tool-search.js";
import { renderToolResultForModel } from "../tools/result-helpers.js";
import { toolSearchResultNames } from "../tools/tool-search-result.js";
import { referenceSearchLoads } from "../anthropic-client/deferred-tools.js";
import { withClientToolSearch } from "../codex-client/client-tool-search.js";
import { inlineToolLoads } from "./adapters/openai-compat/local-tool-loads.js";

function tool(name: string, description: string): ToolDefinition {
  return { name, description, parameters: { type: "object", properties: {} }, async execute() { return { content: "" }; } };
}

const computer = tool("computer", "Control the real mouse and keyboard to operate any app on the desktop.");

async function renderedSearch(query: string): Promise<string> {
  const registry = new UnifiedToolRegistry();
  registry.register(computer, { tags: ["desktop"] });
  registry.register(tool("read", "Read a file."), { tags: ["files"] });
  return renderToolResultForModel(await createToolSearchTool(registry).execute({ query }));
}

/** What loads a found tool for each provider's next request, beyond the op's own
 *  tool set (tool-augmentation.ts), which every provider reads. */
type WireReader = "anthropic-reference" | "codex-client-search" | "local-inline" | "op-tool-set";
const READER: Record<keyof typeof PROVIDERS, WireReader> = {
  anthropic: "anthropic-reference",
  "anthropic-api": "anthropic-reference",
  codex: "codex-client-search",
  openai: "op-tool-set",
  xai: "op-tool-set",
  gemini: "op-tool-set",
  cerebras: "op-tool-set",
  local: "local-inline",
  "ollama-cloud": "op-tool-set",
  custom: "op-tool-set",
} as Record<keyof typeof PROVIDERS, WireReader>;

async function loadedBy(reader: WireReader, rendered: string): Promise<string[]> {
  if (reader === "op-tool-set") return toolSearchResultNames(rendered);
  if (reader === "anthropic-reference") {
    const { deferred } = referenceSearchLoads([
      { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "tool_search", input: { query: "computer" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: rendered }] },
    ] as never, new Set(["computer", "read", "tool_search"]));
    return [...deferred];
  }
  if (reader === "codex-client-search") {
    const tools = [computer, tool("tool_search", "Load tools.")].map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.parameters, strict: false }));
    const { input } = withClientToolSearch("gpt-6.2-sol", [
      { type: "function_call", name: "tool_search", call_id: "c1", arguments: "{\"query\":\"computer\"}" },
      { type: "function_call_output", call_id: "c1", output: rendered },
    ], tools as never);
    const out = input[1] as { tools?: Array<{ name: string }> };
    return (out.tools ?? []).map((t) => t.name);
  }
  const messages: ChatCompletionMessageParam[] = [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "tool_search", arguments: "{\"query\":\"computer\"}" } }] },
    { role: "tool", tool_call_id: "c1", content: rendered },
  ];
  const { tools } = inlineToolLoads(messages, [computer]);
  return tools.length === 0 ? ["computer"] : [];
}

describe("a rendered tool_search result loads its tools", () => {
  it("carries the renderer's status header (the shape every reader must take)", async () => {
    expect((await renderedSearch("computer")).startsWith("[ok]")).toBe(true);
  });

  it("names the tools it found, by keyword and by exact name", async () => {
    expect(toolSearchResultNames(await renderedSearch("mouse keyboard desktop"))).toContain("computer");
    expect(toolSearchResultNames(await renderedSearch("computer"))).toEqual(["computer"]);
  });

  it("still reads a result with no header (rows written before the tool set metadata)", () => {
    expect(toolSearchResultNames(JSON.stringify([{ name: "computer", description: "" }]))).toEqual(["computer"]);
  });

  it("loads nothing from a no-match or error result", () => {
    expect(toolSearchResultNames("No tools matched the query.")).toEqual([]);
    expect(toolSearchResultNames("[error]\nsearch failed")).toEqual([]);
  });

  it("lists every provider", () => {
    expect(Object.keys(READER).sort()).toEqual(Object.keys(PROVIDERS).sort());
  });

  for (const [provider, reader] of Object.entries(READER)) {
    it(`${provider} (${reader}) loads computer from the result`, async () => {
      const rendered = await renderedSearch("computer");
      expect(toolSearchResultNames(rendered)).toContain("computer");
      expect(await loadedBy(reader, rendered)).toContain("computer");
    });
  }
});
