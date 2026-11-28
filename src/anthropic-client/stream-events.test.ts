// A tool call's arguments arrive in pieces, and a long one (a file's contents)
// is minutes of pieces with no text. Each piece is reported, so a caller knows
// the stream is alive before the whole call is.
import { describe, expect, it } from "vitest";
import { newSseState, sseEvents } from "./stream-events.js";

const wire = (name: string) => name;

describe("sseEvents while a tool call is being written", () => {
  it("yields a tool_input for each piece of the arguments, then the whole tool_call", () => {
    const s = newSseState();
    const out = [
      { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "write" } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{\"path\":\"a.ts\"," } },
      { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "\"content\":\"x\"}" } },
      { type: "content_block_stop" },
    ].flatMap((frame) => [...sseEvents(frame, s, wire)]);
    expect(out).toEqual([
      { type: "tool_input", name: "write", delta: "{\"path\":\"a.ts\"," },
      { type: "tool_input", name: "write", delta: "\"content\":\"x\"}" },
      { type: "tool_call", id: "t1", name: "write", arguments: "{\"path\":\"a.ts\",\"content\":\"x\"}" },
    ]);
  });
});
