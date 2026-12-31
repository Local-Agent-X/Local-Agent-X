// A summary written by a model on this machine is sized to the window its call
// runs at, not to the window on record. The record keeps what the last sweep
// saw loaded: sized by it, a small model since unloaded was sent 40,000 tokens
// for a call that runs at 16,384. The whole path runs here, from the summary to
// the request; only the runtime's answers and the size LAX decided are scripted.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

const MODEL = "the-local-model:latest";
const ROOT = "http://127.0.0.1:11498";
const ON_RECORD = 262_144;
const sized = vi.hoisted(() => ({ applied: undefined as number | undefined, settled: undefined as number | undefined }));

vi.mock("../providers/resolve-provider-context.js", () => ({
  resolveProviderContext: async () => ({ provider: "local", apiKey: "ollama", model: "the-local-model:latest" }),
}));
vi.mock("../local-runtimes/context-sizing.js", async (original) => ({
  ...(await original<typeof import("../local-runtimes/context-sizing.js")>()), appliedContext: () => sized.applied,
}));
vi.mock("../local-runtimes/context-sizing-tenants.js", async (original) => ({
  ...(await original<typeof import("../local-runtimes/context-sizing-tenants.js")>()), settledContext: async () => sized.settled,
}));

const { invalidateLocalRuntimes, restoreProjectedLocalRuntime } = await import("../local-runtimes/index.js");
const { resolveContextWindow } = await import("./model-windows.js");
const { DISPATCH_NUM_CTX, _resetResidencyCache } = await import("../local-runtimes/residency.js");
const { resetClassifierBreakers } = await import("../classifiers/classify-with-llm.js");
const { summarizeOldMessages } = await import("./compaction.js");
const { LOCAL_SUMMARY_BUDGET } = await import("./summary-budget.js");

const LONG: ChatCompletionMessageParam[] = Array.from({ length: 600 }, (_, i) =>
  ({ role: i ? "assistant" : "user", content: `message ${i} ${"word ".repeat(150)}` }));
const SMALL = 2e9;
const LARGE = 17e9;

let dir: string;
let loadedAt: number | null;
let sent: Array<{ prompt: string; numCtx: number | undefined }>;

/** What discovery found: the model, with the window it was once loaded at. */
function onRecord(kind: "ollama" | "openai-compat", sizeBytes: number): void {
  const path = join(dir, "runtime.json");
  writeFileSync(path, JSON.stringify({
    id: "r", kind, label: "r", endpoint: { baseUrl: ROOT, origin: "auto" }, chatBaseUrl: `${ROOT}/v1`, refreshedAt: Date.now(),
    models: [{ id: MODEL, contextWindow: ON_RECORD, tools: null, sizeBytes }],
  }));
  restoreProjectedLocalRuntime(path);
}

async function answer(input: unknown, init?: RequestInit): Promise<Response> {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
  const body = () => JSON.parse(String(init?.body)) as { prompt?: string; messages?: Array<{ content: string }>; options?: { num_ctx?: number } };
  if (path === "/api/ps") return Response.json({ models: loadedAt === null ? [] : [{ name: MODEL, context_length: loadedAt }] });
  if (path === "/api/generate") {
    sent.push({ prompt: body().prompt!, numCtx: body().options?.num_ctx });
    return Response.json({ response: "DECISIONS: blue tiles." });
  }
  if (path === "/api/v0/models") {
    return Response.json({ data: [{ id: MODEL, max_context_length: ON_RECORD, ...(loadedAt === null ? { state: "not-loaded" } : { state: "loaded", loaded_context_length: loadedAt }) }] });
  }
  if (path === "/v1/chat/completions") {
    sent.push({ prompt: body().messages!.map((m) => m.content).join("\n"), numCtx: undefined });
    return Response.json({ choices: [{ message: { content: "DECISIONS: blue tiles." }, finish_reason: "stop" }] });
  }
  return new Response("", { status: 404 });
}

/** The one request a summary of a long chat makes. */
async function requestFor(): Promise<{ transcriptChars: number; numCtx: number | undefined }> {
  expect(await summarizeOldMessages(LONG, { sessionId: null, windowTokens: ON_RECORD })).toBe("DECISIONS: blue tiles.");
  expect(sent).toHaveLength(1);
  const { prompt, numCtx } = sent[0];
  return { transcriptChars: prompt.length - prompt.indexOf("Conversation segment to summarize"), numCtx };
}
function expectSize(chars: number, wanted: number): void {
  expect(chars).toBeGreaterThan(wanted * 0.9);
  expect(chars).toBeLessThan(wanted + 300);
}

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "lax-summary-window-")); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => {
  loadedAt = null;
  sent = [];
  sized.applied = sized.settled = undefined;
  _resetResidencyCache();
  resetClassifierBreakers();
  vi.stubGlobal("fetch", vi.fn(answer));
});
afterEach(() => { vi.unstubAllGlobals(); invalidateLocalRuntimes(); });

describe("a summary by a model on Ollama is sized by the num_ctx its call carries", () => {
  it("small, unloaded since the sweep, never sized: 16,384, whatever is on record", async () => {
    onRecord("ollama", SMALL);
    expect(resolveContextWindow(MODEL)).toEqual({ tokens: ON_RECORD, provenance: "probed" });
    const { transcriptChars, numCtx } = await requestFor();
    expect(numCtx).toBe(DISPATCH_NUM_CTX);
    expectSize(transcriptChars, LOCAL_SUMMARY_BUDGET.transcriptChars);
  });

  it("loaded: at the size it is loaded at now", async () => {
    onRecord("ollama", LARGE);
    loadedAt = 65_536;
    const { transcriptChars, numCtx } = await requestFor();
    expect(numCtx).toBe(65_536);
    expectSize(transcriptChars, 49_152);
  });

  it("sized by LAX and not loaded: at the size settled on for this load, not the one on file", async () => {
    onRecord("ollama", LARGE);
    sized.applied = 196_608;
    sized.settled = 98_304;
    const { transcriptChars, numCtx } = await requestFor();
    expect(numCtx).toBe(98_304);
    expectSize(transcriptChars, 73_728);
  });

  it("large, not loaded, never sized: the runtime's default, which nothing states", async () => {
    onRecord("ollama", LARGE);
    const { transcriptChars, numCtx } = await requestFor();
    expect(numCtx).toBeUndefined();
    expectSize(transcriptChars, LOCAL_SUMMARY_BUDGET.transcriptChars);
  });
});

describe("a summary by a model on another runtime is sized by what it is loaded at now", () => {
  it("loaded smaller than on record", async () => {
    onRecord("openai-compat", LARGE);
    loadedAt = 65_536;
    expectSize((await requestFor()).transcriptChars, 49_152);
  });

  it("not loaded: nothing says what it will load at", async () => {
    onRecord("openai-compat", LARGE);
    expectSize((await requestFor()).transcriptChars, LOCAL_SUMMARY_BUDGET.transcriptChars);
  });
});
