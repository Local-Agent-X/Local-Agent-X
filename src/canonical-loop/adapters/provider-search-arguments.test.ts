// Every lane that searches on its provider hands the loop what the search was
// for, so the chat can show the search (turn-loop/provider-search-record.ts).
// Each lane's two hops are driven here: its transport turning the provider's
// report into `tool_observed`, and its adapter reporting that to the loop. A
// lane in SEARCH_BY_LANE that searches on its provider and is not listed fails
// (AGENTS.md: a model-path change lands for every provider).
import { describe, expect, it, vi } from "vitest";

const SEARCH_ARGS = JSON.stringify({ query: "best restaurants in mckinney" });

vi.mock("../../anthropic-client/index.js", () => ({
  async *streamAnthropicResponse() {
    yield { type: "mcp_activity", name: "WebSearch", arguments: SEARCH_ARGS };
    yield { type: "done" };
  },
}));
vi.mock("../../auth/anthropic.js", () => ({ getAnthropicApiKey: async () => "cli", getAnthropicDirectToken: async () => null }));
vi.mock("../../auth/index.js", () => ({ getApiKey: async () => "tok" }));
vi.mock("../../providers/adapters/openai-http.js", () => ({
  openaiHttpAdapter: {
    async *stream() {
      yield { type: "mcp_activity", toolName: "WebSearch", arguments: SEARCH_ARGS };
      yield { type: "done", stopReason: "end_turn" };
    },
  },
}));
vi.mock("../../providers/adapters/codex-cli.js", () => ({
  CodexCliAdapter: class {
    async *stream() {
      yield { type: "mcp_activity", toolName: "WebSearch", arguments: SEARCH_ARGS };
      yield { type: "done" };
    }
  },
}));

const { SEARCH_BY_LANE } = await import("../../providers/provider-web-search.js");
const { defaultAnthropicTransport } = await import("./anthropic-transport.js");
const { streamConsume } = await import("./anthropic/stream-consume.js");
const { defaultCodexTransport } = await import("./codex-transport.js");
const { CodexAdapter } = await import("./codex.js");
const { GeminiNativeAdapter } = await import("./gemini-native.js");
const { streamOnce } = await import("./openai-compat/stream-once.js");

type AdapterReport = import("../adapter-contract.js").AdapterReport;
type Lane = import("../../providers/provider-web-search.js").SearchLane;

const observed = (reports: Array<{ kind?: string; type?: string }>) => reports.filter((r) => r.kind === "tool_observed" || r.type === "tool_observed");
const signal = new AbortController().signal;

async function drain<T>(events: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const e of events) out.push(e);
  return out;
}

const replay = (events: unknown[]) => ({ async *stream() { for (const e of events) yield e; } });
const searchEvent = { type: "tool_observed", name: "WebSearch", arguments: SEARCH_ARGS };

async function claudeLane(): Promise<void> {
  const req = { model: "claude-opus-5-5", systemPrompt: "", messages: [], tools: [], signal };
  expect(observed(await drain(defaultAnthropicTransport().stream(req as never)))).toEqual([searchEvent]);
  const reports: AdapterReport[] = [];
  await streamConsume(replay([searchEvent, { type: "done" }]) as never, req as never, (r) => reports.push(r), { isAborted: () => false });
  expect(observed(reports)).toEqual([{ kind: "tool_observed", tool: "WebSearch", arguments: SEARCH_ARGS }]);
}

/** How each lane with a provider search is driven. */
const LANE_CHECKS: Partial<Record<Lane, () => Promise<void>>> = {
  "claude-cli": claudeLane,
  "claude-api": claudeLane,
  async codex() {
    const req = { model: "gpt-6.2", systemPrompt: "", messages: [], tools: [], signal };
    expect(observed(await drain(defaultCodexTransport().stream(req as never) as AsyncIterable<{ type: string }>))).toEqual([searchEvent]);
    const reports: AdapterReport[] = [];
    await new CodexAdapter({ transport: replay([searchEvent, { type: "done" }]) as never, model: "gpt-6.2" })
      .runTurn({ opId: "op", turnIdx: 0, messages: [], tools: [] }, (r) => reports.push(r));
    expect(observed(reports)).toEqual([{ kind: "tool_observed", tool: "WebSearch", arguments: SEARCH_ARGS }]);
  },
  async xai() {
    // Grok's Responses stream reaches the loop through the OpenAI-compatible adapter.
    const reports: AdapterReport[] = [];
    const req = { apiKey: "k", baseURL: "https://api.x.ai/v1", model: "grok-4.7", systemPrompt: "", messages: [], tools: [] };
    await streamOnce(req as never, (r) => reports.push(r), { isAborted: () => false });
    expect(observed(reports)).toEqual([{ kind: "tool_observed", tool: "WebSearch", arguments: SEARCH_ARGS }]);
  },
  async gemini() {
    // The transport hop (grounding metadata → tool_observed) is gemini-provider-search.test.ts's.
    const reports: AdapterReport[] = [];
    await new GeminiNativeAdapter({ transport: replay([searchEvent, { type: "done" }]) as never, model: "gemini-4-pro", apiKey: "k" })
      .runTurn({ opId: "op", turnIdx: 0, messages: [], tools: [] }, (r) => reports.push(r));
    expect(observed(reports)).toEqual([{ kind: "tool_observed", tool: "WebSearch", arguments: SEARCH_ARGS }]);
  },
};

describe("a provider's own search reaches the loop with what it searched for", () => {
  it("every lane that searches on its provider is driven here", () => {
    const providerLanes = (Object.keys(SEARCH_BY_LANE) as Lane[]).filter((l) => "provider" in SEARCH_BY_LANE[l]);
    expect(Object.keys(LANE_CHECKS).sort()).toEqual(providerLanes.sort());
  });

  for (const [lane, check] of Object.entries(LANE_CHECKS)) {
    it(lane, async () => { await check!(); });
  }
});
