// Every provider's notes to the user reach the loop as the reply's text.
//
// Between tool calls a model writes the user a line on what it found and what
// it does next. The chat shows the reply's text, and keep-user-posted counts a
// step with none as silent. The newer Claude models write that line as a
// thinking block, so for them it was filed as reasoning: shown only under the
// collapsed Thinking block, and counted as silence (2026-12-21, a Fable 5.2
// chat: 74 steps of thinking, 11 with text, 17 "the user has not heard from
// you" notes). The owner's rule is that a fix in the model path lands for
// every provider (AGENTS.md). So every file that opens a provider stream is
// listed here with where that line arrives on it, and a new one fails this
// test until it is added.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { newSseState, sseEvents } from "../anthropic-client/stream-events.js";
import { createCliStreamState, processStreamLine } from "../anthropic-client/stream-cli/stream-parse.js";
import { thinkingDisplayFor } from "../anthropic-client/thinking-display.js";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Each file that opens a provider stream, and where a note to the user arrives
 * on it. `marked`: the provider returns the note in a reasoning block and can
 * say which blocks are notes; the stream reports those as words (proved
 * below). `text`: the provider's wire keeps reasoning and reply apart and has
 * no note inside its reasoning, so the note is reply text already. `cannot`:
 * the note is in the reasoning and the lane has no way to ask which part.
 */
const PROVIDER_STREAMS: Record<string, { marked: string } | { text: string } | { cannot: string }> = {
  "canonical-loop/adapters/anthropic-transport.ts": { marked: "HTTP: thinking.display \"updates\" (anthropic-client/thinking-display.ts); the hidden CLI lane is the `cannot` proved below" },
  "canonical-loop/adapters/codex-transport.ts": { text: "relays providers/adapters/codex-cli.ts" },
  "providers/adapters/codex-cli.ts": { text: "Responses API: a message item's output_text; the reasoning item holds summaries of reasoning only" },
  "providers/adapters/openai-http.ts": { text: "Chat Completions: delta.content; delta.reasoning / reasoning_content is the reasoning (Grok, GPT, every OpenAI-compatible endpoint)" },
  "canonical-loop/adapters/gemini-native-transport.ts": { text: "generateContent: a text part; a part with thought:true is the reasoning" },
  "providers/adapters/ollama-native.ts": { text: "/api/chat: message.content; message.thinking is the reasoning" },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(p);
    return e.name.endsWith(".ts") && !e.name.endsWith(".test.ts") ? [p] : [];
  });
}

describe("a note the model writes to the user between tool calls", () => {
  it("is accounted for by every file that opens a provider stream", () => {
    const opens = ["providers", "canonical-loop/adapters", "anthropic-client", "codex-client"]
      .flatMap((d) => sourceFiles(join(SRC, d)))
      .filter((f) => /\*\s*stream\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f).split("\\").join("/"));
    expect(opens.sort()).toEqual(Object.keys(PROVIDER_STREAMS).sort());
  });

  const noteBlock = [
    { type: "content_block_start", content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "The server is up. Opening the page." } },
    { type: "content_block_stop" },
  ];

  it("Claude over HTTP: a model that writes it as thinking is asked to mark it, and it is reported as words", () => {
    expect(thinkingDisplayFor("claude-fable-5-2")).toBe("updates");
    const s = newSseState(true);
    const events = noteBlock.flatMap((frame) => [...sseEvents(frame, s, (n) => n)]);
    expect(events.filter((e) => e.type === "progress_update")).toEqual([{ type: "progress_update", delta: "The server is up. Opening the page." }]);
    // Nothing of it is left on the reasoning lane.
    expect(events.filter((e) => e.type === "thinking" && e.delta)).toEqual([]);
  });

  it("Claude through the CLI: the CLI builds its own request, so the note stays with the reasoning", () => {
    const line = JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "The server is up." } } });
    expect([...processStreamLine(line, createCliStreamState(), new Set(["write"]))]).toEqual([{ type: "thinking", delta: "The server is up." }]);
  });
});
