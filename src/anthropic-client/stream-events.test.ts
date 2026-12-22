// A tool call's arguments arrive in pieces, and a long one (a file's contents)
// is minutes of pieces with no text. Each piece is reported, so a caller knows
// the stream is alive before the whole call is.
import { describe, expect, it } from "vitest";
import { newSseState, sseEvents, type SseState } from "./stream-events.js";
import { INTERRUPTED_UPDATE } from "./thinking-display.js";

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

// On the models that write their note to the user as a thinking block, the
// request asks for `display: "updates"`: reasoning comes back empty and a
// thinking block with text is the note (thinking-display.ts).
describe("sseEvents on a response asked for progress updates", () => {
  const thinkingBlock = (text: string, signature: string) => [
    { type: "content_block_start", content_block: { type: "thinking", thinking: "", signature: "" } },
    ...(text ? [{ type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } }] : []),
    { type: "content_block_delta", delta: { type: "signature_delta", signature } },
    { type: "content_block_stop" },
  ];
  const toolUse = [
    { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "read" } },
    { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{}" } },
    { type: "content_block_stop" },
  ];
  const run = (s: SseState, frames: Array<Record<string, unknown>>) => frames.flatMap((frame) => [...sseEvents(frame, s, wire)]);

  it("reports the note as a progress update, whole, and the empty reasoning as thinking with no text", () => {
    const s = newSseState(true);
    const note = "Tokens in auth.py last an hour. Checking whether session.py refreshes them.";
    const out = run(s, [...thinkingBlock("", "sig-reasoning"), ...thinkingBlock(note, "sig-note"), ...toolUse]);
    expect(out).toEqual([
      { type: "thinking", delta: "" },
      { type: "thinking", delta: "" },
      { type: "progress_update", delta: note },
      { type: "tool_input", name: "read", delta: "{}" },
      { type: "tool_call", id: "t1", name: "read", arguments: "{}" },
    ]);
    // Both blocks are kept as they came, to send back.
    expect(s.thinkingBlocks).toEqual([
      { type: "thinking", thinking: "", signature: "sig-reasoning" },
      { type: "thinking", thinking: note, signature: "sig-note" },
    ]);
  });

  it("a note that arrives in pieces is one progress update", () => {
    const out = run(newSseState(true), [
      { type: "content_block_start", content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "The build passes. " } },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Running the tests next." } },
      { type: "content_block_stop" },
    ]);
    expect(out.filter((e) => e.type === "progress_update")).toEqual([{ type: "progress_update", delta: "The build passes. Running the tests next." }]);
  });

  it("the sentence the API writes for work a stop cut short is not the model's word to the user", () => {
    const out = run(newSseState(true), thinkingBlock(INTERRUPTED_UPDATE, "sig"));
    expect(out).toEqual([{ type: "thinking", delta: "" }, { type: "thinking", delta: INTERRUPTED_UPDATE }]);
  });

  it("a ping while a thinking block is open says the model is still at work, and outside one says nothing", () => {
    const s = newSseState(true);
    expect(run(s, [{ type: "ping" }])).toEqual([]);
    run(s, [{ type: "content_block_start", content_block: { type: "thinking", thinking: "", signature: "" } }]);
    expect(run(s, [{ type: "ping" }])).toEqual([{ type: "thinking", delta: "" }]);
  });

  it("a response not asked for them keeps thinking text on the reasoning lane, as it streams", () => {
    const out = run(newSseState(), thinkingBlock("weighing the two fixes", "sig"));
    expect(out).toEqual([{ type: "thinking", delta: "" }, { type: "thinking", delta: "weighing the two fixes" }]);
  });
});
