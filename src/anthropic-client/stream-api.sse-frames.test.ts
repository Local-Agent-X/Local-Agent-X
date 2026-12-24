import { afterEach, describe, expect, it, vi } from "vitest";

import { streamViaAPI } from "./stream-api.js";
import type { StreamEvent } from "./types.js";

const text = (t: string) => `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: t } })}\n\n`;

function run(signal?: AbortSignal) {
  return streamViaAPI({
    token: "sk-ant-api03-test", model: "claude-sonnet-4-6",
    messages: [{ role: "user", content: "hi" }], systemPrompt: "test", signal,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("streamViaAPI: the reply's body, read as it arrives", () => {
  it("joins frames and characters split across reads, and skips [DONE] and frames that are not JSON", async () => {
    const bytes = new TextEncoder().encode(`event: x\n${text("héllo")}data: {broken\n\n${text(" there")}data: [DONE]\n\n`);
    const body = new ReadableStream<Uint8Array>({
      start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const events: StreamEvent[] = [];
    for await (const ev of run()) events.push(ev);
    expect(events.map(e => [e.type, e.delta])).toEqual([["text", "héllo"], ["text", " there"], ["done", undefined]]);
  });

  it("an abort mid-reply cancels the body and ends the stream", async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text("one"))); }, cancel });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 200 })));
    const abort = new AbortController();
    const seen: string[] = [];
    for await (const ev of run(abort.signal)) {
      seen.push(ev.type);
      if (ev.type === "text") abort.abort();
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(seen).toEqual(["text", "done"]);
  });
});
