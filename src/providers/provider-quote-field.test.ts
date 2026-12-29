// Every provider's model is offered the `quote` a memory save rests on.
//
// The field is part of the tools' schemas, and each provider's request puts a
// schema in a shape of its own; one that dropped or renamed the field would leave
// that provider's saves without a quote, silently. So every file that puts a
// tool's schema in a request is listed here with how it carries the field, and a
// new one fails this test until it is added.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPersonalAgentTools } from "../agents/personal-tools.js";
import { buildCliPrompt } from "../anthropic-client/stream-cli/prompt-builder.js";
import { streamViaAPI } from "../anthropic-client/stream-api.js";
import { withClientToolSearch } from "../codex-client/client-tool-search.js";
import type { MemoryIndex } from "../memory/index.js";
import { createFactsTools } from "../memory/tools/facts.js";
import { createSaveTools } from "../memory/tools/save.js";
import { handleMcpRoutes } from "../routes/mcp.js";
import { createProjectTools } from "../tools/project-tools.js";
import { compactSchemaDescriptions } from "../tools/tier-tool-set.js";
import { formatToolSearchResult } from "../tools/tool-search-result.js";
import { CodexCliAdapter } from "./adapters/codex-cli.js";
import { buildOllamaChatBody } from "./adapters/ollama-native-request.js";
import { OpenAIHttpAdapter } from "./adapters/openai-http.js";
import { xaiResponsesStream } from "./adapters/xai-responses.js";
import { toCodexTools, toGeminiTools } from "./shared/tool-shape.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Each file that reads or places a tool's schema for a provider. `sends`: it
 *  builds what a provider receives, proved below under that name. `relays`: it
 *  hands the schema on whole to one that does, or puts it in no request. */
const SCHEMA_FILES: Record<string, { sends: string } | { relays: string }> = {
  "anthropic-client/stream-api.ts": { sends: "Claude over HTTP" },
  "anthropic-client/deferred-tools.ts": { relays: "a loaded tool's definition, to stream-api.ts" },
  "anthropic-client/stream-cli/prompt-builder.ts": { sends: "Claude through the CLI, tools as text" },
  "routes/mcp.ts": { sends: "Claude through the CLI, over MCP" },
  "providers/adapters/codex-cli.ts": { sends: "Codex" },
  "codex-client/client-tool-search.ts": { sends: "Codex, a tool a search loaded" },
  "providers/adapters/xai-responses.ts": { sends: "Grok on the Responses API" },
  "providers/adapters/openai-http.ts": { sends: "an OpenAI-compatible endpoint" },
  "providers/adapters/ollama-native-request.ts": { sends: "Ollama" },
  "canonical-loop/adapters/gemini-native-transport.ts": { sends: "Gemini" },
  "providers/shared/tool-shape.ts": { relays: "the shapes the files above build with" },
  "canonical-loop/adapters/anthropic/helpers.ts": { relays: "to stream-api.ts or the CLI" },
  "canonical-loop/adapters/codex.ts": { relays: "to codex-transport.ts" },
  "canonical-loop/adapters/codex-transport.ts": { relays: "to codex-cli.ts" },
  "canonical-loop/adapters/gemini-native.ts": { relays: "to gemini-native-transport.ts" },
  "canonical-loop/adapters/openai-compat.ts": { relays: "to openai-http.ts or ollama-native.ts" },
  "canonical-loop/adapters/openai-compat/local-tool-loads.ts": { relays: "a loaded tool's schema, as text in the search's result" },
  "canonical-loop/adapters/openai-compat/turn-trace.ts": { relays: "a trace on this machine" },
  "canonical-loop/adapters/hosted-turn-trace.ts": { relays: "a trace on this machine" },
};

type Schema = { strict?: boolean; properties?: Record<string, { type?: string; description?: string; items?: { type?: string } }>; required?: string[] };
type Sent = Record<string, Schema | undefined>;

const noMemory = {} as MemoryIndex;
const SAVES = ["remember", "update_fact", "memory_save", "memory_set_user_field", "memory_update_profile", "agent_note", "project_create", "project_brief_update"];
const TOOLS = [...createFactsTools(noMemory), ...createSaveTools(noMemory), ...createPersonalAgentTools(), ...createProjectTools()]
  .filter((t) => SAVES.includes(t.name))
  .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters as Record<string, unknown> }));

afterEach(() => vi.unstubAllGlobals());

/** The body a client posts, with the provider's reply cut short. */
async function posted(stream: () => AsyncIterable<unknown>): Promise<{ tools: Array<Record<string, unknown>> }> {
  const bodies: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init: { body: string }) => {
    bodies.push(init.body);
    return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  }));
  for await (const _ of stream()) { /* drain */ }
  return JSON.parse(bodies[0]);
}

const byName = (tools: Array<Record<string, unknown>>, schemaKey: string): Sent =>
  Object.fromEntries(tools.map((t) => [t.name as string, { ...(t[schemaKey] as Schema), ...("strict" in t ? { strict: t.strict as boolean } : {}) }]));

/** The senders whose API turns strict mode on, making every parameter required,
 *  for a tool that does not say `strict: false` (the Responses API). Chat
 *  Completions, Claude, Gemini and Ollama leave optional parameters optional. */
const SAYS_NOT_STRICT = new Set(["Codex", "Codex, a tool a search loaded", "Grok on the Responses API"]);
const request = { apiKey: "test-key", model: "test-model", systemPrompt: "sys", messages: [{ role: "user" as const, content: "go" }], tools: TOOLS } as never;

/** What each provider is sent, by tool. */
const SENT: Record<string, () => Promise<Sent> | Sent> = {
  "Claude over HTTP": async () => byName((await posted(() => streamViaAPI({
    token: "sk-ant-api03-test", model: "claude-sonnet-4-6", messages: [{ role: "user", content: "go" }], systemPrompt: "sys", tools: TOOLS,
  }))).tools, "input_schema"),
  "Claude through the CLI, tools as text": () => {
    const prompt = buildCliPrompt({ systemPrompt: "sys", messages: [{ role: "user", content: "go" }], mode: "prompt-inject", tools: TOOLS } as never);
    const schemas = [...prompt.matchAll(/^ {2}Parameters: (.+)$/gm)].map((m) => JSON.parse(m[1]) as Schema);
    return Object.fromEntries(TOOLS.map((t, i) => [t.name, schemas[i]]));
  },
  "Claude through the CLI, over MCP": async () => {
    let body = "";
    const res = { writeHead() { return res; }, end(chunk?: string) { body = chunk ?? body; return res; } };
    await handleMcpRoutes("GET", new URL("http://127.0.0.1/api/mcp/tools"), { headers: {} } as never, res as never, { allAgentTools: TOOLS } as never, "operator");
    return byName(JSON.parse(body).tools, "inputSchema");
  },
  "Codex": async () => byName((await posted(() => new CodexCliAdapter().stream(request))).tools, "parameters"),
  "Codex, a tool a search loaded": () => {
    const search = { name: "tool_search", description: "Find a tool.", parameters: { type: "object", properties: {} } };
    const { input } = withClientToolSearch("gpt-5.6-sol", [
      { type: "function_call", name: "tool_search", call_id: "c1", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: formatToolSearchResult(TOOLS) },
    ], toCodexTools([search, ...TOOLS]));
    return byName((input[1] as { tools: Array<Record<string, unknown>> }).tools, "parameters");
  },
  "Grok on the Responses API": async () =>
    byName((await posted(() => xaiResponsesStream({ ...(request as object), baseURL: "https://api.x.ai/v1", model: "grok-4.7" } as never))).tools, "parameters"),
  "an OpenAI-compatible endpoint": async () =>
    byName((await posted(() => new OpenAIHttpAdapter().stream(request))).tools.map((t) => t.function as Record<string, unknown>), "parameters"),
  "Ollama": () => {
    const body = buildOllamaChatBody(request, { useTools: true, extraBody: {}, think: undefined, numPredict: undefined, includeFormat: false, keepAlive: "5m" });
    return byName((body.tools as Array<{ function: Record<string, unknown> }>).map((t) => t.function), "parameters");
  },
  // The body itself is checked inside the sealed module that builds it
  // (canonical-loop/adapters/gemini-quote-field.test.ts); this is its shape.
  "Gemini": () => byName(toGeminiTools(TOOLS)[0].functionDeclarations as never, "parameters"),
  "a small model's shortened schemas": () => Object.fromEntries(TOOLS.map((t) => [t.name, compactSchemaDescriptions(t.parameters) as Schema])),
};

describe("the quote a memory save rests on", () => {
  it("is accounted for by every file that places a tool's schema for a provider", () => {
    const files = ["providers", "canonical-loop/adapters", "anthropic-client", "codex-client", "routes"].flatMap((d) =>
      readdirSync(join(SRC, d), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".ts") && !/\.test(-helper)?\.ts$/.test(e.name))
        .map((e) => join(e.parentPath, e.name)));
    const placing = files.filter((f) => /to(OpenAI|Codex|Anthropic|Gemini)Tools\(|\.parameters\b|inputSchema|input_schema/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(placing.sort()).toEqual(Object.keys(SCHEMA_FILES).sort());
    for (const how of Object.values(SCHEMA_FILES)) if ("sends" in how) expect(Object.keys(SENT)).toContain(how.sends);
  });

  it.each(Object.entries(SENT))("is optional to %s: no tool is sent on terms that make every parameter required", async (name, sent) => {
    const schemas = await sent();
    for (const tool of SAVES) expect(schemas[tool]?.strict, tool).toBe(SAYS_NOT_STRICT.has(name) ? false : undefined);
  });

  it.each(Object.entries(SENT))("reaches %s, on every tool that saves, and is never required", async (_name, sent) => {
    expect(TOOLS.map((t) => t.name).sort()).toEqual([...SAVES].sort());
    const schemas = await sent();
    for (const name of SAVES) {
      const schema = schemas[name];
      expect(schema?.properties?.quote, name).toEqual({ type: "string", description: expect.stringMatching(/user's exact words .*empty if none$/) });
      expect(schema?.required ?? [], name).not.toContain("quote");
    }
    expect(schemas.remember?.properties?.quotes).toEqual({ type: "array", items: { type: "string" }, description: expect.stringContaining("same order") });
    expect(schemas.remember?.required ?? []).not.toContain("quotes");
  });
});
