// A reply that arrives in parts within one model call reads as paragraphs on
// every provider. Each lane is listed with the boundary its wire gives, or why
// it has none, so a new lane fails here until it is placed (AGENTS.md: a
// model-path change lands for every provider).
import { describe, expect, it } from "vitest";
import { newSseState, sseEvents } from "../anthropic-client/stream-events.js";
import { createCliStreamState, processStreamLine } from "../anthropic-client/stream-cli/stream-parse.js";
import { processFrame } from "../anthropic-client/warm-pool/stream-prompt.js";
import { createCodexStreamState, processCodexEvent } from "../codex-client/stream-parse.js";
import type { CodexStreamEvent } from "../codex-client/types.js";
import { SEARCH_BY_LANE, type SearchLane } from "./provider-web-search.js";
import { ReplyParts } from "./reply-parts.js";

const PARTS_BY_LANE: Record<SearchLane, { boundary: string } | { none: string }> = {
  codex: { boundary: "a message item of its own" },
  xai: { boundary: "a message item of its own (the codex parser reads xAI's Responses stream)" },
  "claude-api": { boundary: "a server_tool_use block between two text blocks" },
  "claude-cli": { boundary: "a message of its own after every tool the CLI runs" },
  gemini: { none: "generateContent streams one text; its search is reported beside it, never at a place in it" },
  "openai-compatible": { none: "Chat Completions carries one content string and runs no tool inside a call" },
  ollama: { none: "/api/chat carries one content string and runs no tool inside a call" },
};

type Ev = { type: string; delta?: string };
const textOf = (events: Ev[]) => events.filter((e) => e.type === "text").map((e) => e.delta).join("");
const PLAN = "I'll verify the date.", ANSWER = "It is May 5.";
const WANTED = `${PLAN}\n\n${ANSWER}`;

async function codex(events: object[]): Promise<string> {
  const state = createCodexStreamState();
  const out: Ev[] = [];
  for (const e of events) for await (const y of processCodexEvent(e as CodexStreamEvent, state, "gpt-6.2")) out.push(y as Ev);
  return textOf(out);
}

describe("a reply in several parts", () => {
  it("is accounted for on every lane", () => {
    expect(Object.keys(PARTS_BY_LANE).sort()).toEqual(Object.keys(SEARCH_BY_LANE).sort());
  });

  it("GPT and Grok: each message item is a paragraph, and its pieces are not", async () => {
    const delta = (item_id: string, d: string) => ({ type: "response.output_text.delta", item_id, delta: d });
    expect(await codex([
      delta("m1", "I'll verify "), delta("m1", "the date."), { type: "response.output_text.done", item_id: "m1" },
      { type: "response.output_item.done", item: { type: "web_search_call", action: {} } },
      delta("m2", "It is "), delta("m2", "May 5."), { type: "response.completed", response: { status: "completed", output: [] } },
    ])).toBe(WANTED);
  });

  it("GPT: a source marker held at the end of one part is settled before the break", async () => {
    expect(await codex([
      { type: "response.output_text.delta", item_id: "m1", delta: "Found it \ue200cite\ue202turn1view0\ue201" },
      { type: "response.output_text.annotation.added", item_id: "m1", annotation: { type: "url_citation", url: "https://a.test/x", start_index: 9, end_index: 27 } },
      { type: "response.output_text.delta", item_id: "m2", delta: ANSWER },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ])).toMatch(/^Found it( \(\[a\.test\]\(https:\/\/a\.test\/x\)\))?\n\nIt is May 5\.$/);
  });

  it("Claude over HTTP: text after its search is a paragraph; a cited sentence split over blocks stays whole", () => {
    const s = newSseState();
    const text = (t: string) => [{ type: "content_block_start", content_block: { type: "text", text: "" } }, { type: "content_block_delta", delta: { type: "text_delta", text: t } }, { type: "content_block_stop" }];
    const frames = [...text(PLAN), { type: "content_block_start", content_block: { type: "server_tool_use", name: "web_search" } }, { type: "content_block_stop" }, ...text("It is "), ...text("May 5.")];
    expect(textOf(frames.flatMap((f) => [...sseEvents(f, s, (n) => n)]) as Ev[])).toBe(WANTED);
  });

  const cliFrames = [
    { type: "message_start" }, { type: "content_block_delta", delta: { type: "text_delta", text: PLAN } },
    { type: "message_start" }, { type: "content_block_delta", delta: { type: "text_delta", text: "It is " } }, { type: "content_block_delta", delta: { type: "text_delta", text: "May 5." } },
  ].map((event) => ({ type: "stream_event", event }));

  it("Claude through the CLI: each message is a paragraph", () => {
    const state = createCliStreamState();
    expect(textOf(cliFrames.flatMap((f) => [...processStreamLine(JSON.stringify(f), state, new Set())]) as Ev[])).toBe(WANTED);
  });

  it("Claude through a warm CLI process: each message is a paragraph", () => {
    let full = "";
    const ctx = {
      parts: new ReplyParts(), getAborted: () => false, getFullText: () => full, appendText: (t: string) => { full += t; },
      setUsage: () => {}, getStopReason: () => undefined, setStopReason: () => {},
    };
    expect(textOf(cliFrames.flatMap((f) => [...processFrame(f, ctx)]) as Ev[])).toBe(WANTED);
  });

  it("adds nothing where the model already broke the line, or before the first part", () => {
    const parts = new ReplyParts();
    parts.begin();
    expect(parts.show("One.\n")).toBe("One.\n");
    parts.begin();
    expect(parts.show("Two.")).toBe("Two.");
    parts.begin();
    expect(parts.show("\n\nThree.")).toBe("\n\nThree.");
  });
});
