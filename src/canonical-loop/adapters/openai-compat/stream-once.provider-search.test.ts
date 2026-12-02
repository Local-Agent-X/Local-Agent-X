// A search the provider ran itself (Grok's own, over xAI's Responses API)
// reaches the loop as a tool it observed, never as a call for LAX to run.
import { describe, it, expect, vi } from "vitest";

const streamMock = vi.fn();
vi.mock("../../../providers/adapters/openai-http.js", () => ({
  openaiHttpAdapter: { stream: streamMock },
}));

import { streamOnce } from "./stream-once.js";
import type { AdapterReport } from "../../adapter-contract.js";
import type { ProviderRequest } from "../../../providers/adapter/types.js";

describe("streamOnce and a provider's own search", () => {
  it("reports the search as observed, and only the real tool call as one to run", async () => {
    streamMock.mockImplementation(async function* () {
      yield { type: "mcp_activity", toolName: "WebSearch", arguments: "{\"query\":\"node\"}" };
      yield { type: "tool_call", id: "call_1", name: "save_note", arguments: "{}" };
      yield { type: "done", stopReason: "end_turn" };
    });
    const reports: AdapterReport[] = [];
    const req = { apiKey: "k", baseURL: "https://api.x.ai/v1", model: "grok-4.7", systemPrompt: "", messages: [], tools: [] } as unknown as ProviderRequest;
    const out = await streamOnce(req, (r) => reports.push(r), { isAborted: () => false });
    expect(reports.filter((r) => r.kind === "tool_observed")).toEqual([{ kind: "tool_observed", tool: "WebSearch", arguments: "{\"query\":\"node\"}" }]);
    expect(out.pendingToolCalls.map((c) => c.name)).toEqual(["save_note"]);
  });
});
