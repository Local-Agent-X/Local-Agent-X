import { describe, expect, it } from "vitest";
import { opStreamEvents } from "./op-stream-events.js";
import { LAX_SEARCH_TOOL } from "../../providers/provider-web-search.js";

// The agent lane (voice turns, spawned agents) maps an op's stream chunks to
// events the way the chat lane does (chat-runner/event-pump.ts).
describe("an op's stream chunks on the agent lane", () => {
  it("a provider's own web search becomes the search tool's start and end", () => {
    // Claude searched on its own servers and voice said nothing for the 2-4 s
    // the search ran: the agent lane dropped the marker (2026-12-16).
    const events = opStreamEvents("op_1", { providerSearch: { id: "srv_1", args: { query: "home depot truck rental mckinney" } } });
    expect(events.map((e) => e.type)).toEqual(["tool_start", "tool_end"]);
    expect(events[0]).toMatchObject({ toolName: LAX_SEARCH_TOOL, toolCallId: "srv_1", args: { query: "home depot truck rental mckinney" } });
  });

  it("text, reasoning, replacement, stop notices and tool-writing heartbeats", () => {
    expect(opStreamEvents("op_1", { delta: "Hi" })).toEqual([{ type: "stream", delta: "Hi" }]);
    expect(opStreamEvents("op_1", { reasoning: true, delta: "hm" })).toEqual([{ type: "reasoning", delta: "hm" }]);
    expect(opStreamEvents("op_1", { replace: true, text: "x" })).toEqual([{ type: "stream", replace: true, text: "x" }]);
    expect(opStreamEvents("op_1", { stopped: true, firedBy: "stream-guard" })).toEqual([{ type: "stopped", reason: "Stream stopped early.", firedBy: "stream-guard" }]);
    expect(opStreamEvents("op_1", { writing: "web_search" })).toEqual([{ type: "op_heartbeat", opId: "op_1", phase: "writing", activeTool: "web_search" }]);
  });

  it("an empty or unknown chunk is nothing", () => {
    for (const chunk of [null, {}, { delta: "" }, { reasoning: true }, { providerSearch: {} }]) {
      expect(opStreamEvents("op_1", chunk)).toEqual([]);
    }
  });
});
