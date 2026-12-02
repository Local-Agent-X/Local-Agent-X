// Gemini's own search (Google Search grounding), for providers/provider-web-search.ts:
// sent in web_search's place, off in strict web access, reported when a reply
// was grounded, and a refusal of the pairing falls back to LAX's search.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-gemini-search-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dataDir;
const gemini = await import("./gemini-native-transport.js");

const fn = (name: string) => ({ name, description: name, parameters: { type: "object", properties: {} } });
const TOOLS = [fn("web_search"), fn("read_file")];
function webAccess(mode: "strict" | "permissive"): void {
  writeFileSync(join(dataDir, "security.json"), JSON.stringify({ egressMode: mode }));
}
afterEach(() => { webAccess("permissive"); vi.unstubAllGlobals(); });
afterAll(() => {
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Gemini", () => {
  const req = (model = "gemini-3.8-flash") => ({ model, apiKey: "k", systemPrompt: "", messages: [], tools: TOOLS, signal: new AbortController().signal });
  const sentTools = (model?: string) => gemini.buildGeminiBody(req(model)).tools as Array<Record<string, unknown>>;

  it("sends Google Search beside the function declarations in web_search's place, and LAX's in strict web access", () => {
    const tools = sentTools();
    expect(tools).toContainEqual(gemini.GEMINI_SEARCH_TOOL);
    expect(JSON.stringify(tools)).not.toContain("\"web_search\"");
    webAccess("strict");
    expect(sentTools()).not.toContainEqual(gemini.GEMINI_SEARCH_TOOL);
    expect(JSON.stringify(sentTools())).toContain("\"web_search\"");
  });

  it("reports a grounded reply as the provider's search, and a refusal of the pairing falls back to LAX's search", async () => {
    const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
    const grounded = sse({ candidates: [{ content: { parts: [{ text: "26.14.0" }] }, groundingMetadata: { webSearchQueries: ["node"] }, finishReason: "STOP" }] });
    const bodies: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      if (bodies.length === 1) return new Response("{\"error\":{\"code\":400}}", { status: 400 });
      return new Response(grounded, { status: 200 });
    }));
    const events = [];
    for await (const ev of gemini.defaultGeminiNativeTransport().stream(req("gemini-test-refuses"))) events.push(ev);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain("googleSearch");
    expect(bodies[1]).not.toContain("googleSearch");
    expect(bodies[1]).toContain("\"web_search\"");
    expect(events).toContainEqual({ type: "tool_observed", name: "WebSearch", arguments: JSON.stringify({ queries: ["node"] }) });
    // The model that refused keeps LAX's search; another model still asks Google.
    expect(JSON.stringify(sentTools("gemini-test-refuses"))).not.toContain("googleSearch");
    expect(sentTools()).toContainEqual(gemini.GEMINI_SEARCH_TOOL);
  });
});
