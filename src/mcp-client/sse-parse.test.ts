// The event-stream reader the Streamable HTTP transport depends on: a line
// may end in CR, LF or CRLF, a chunk may end anywhere (inside a CRLF, inside
// a UTF-8 character), and nothing a server sends may grow without bound.
import { describe, expect, it } from "vitest";

import { ReplyTooLarge } from "../net/capped-body.js";
import { readSseEvents, SseEventParser, type SseEvent } from "./sse-parse.js";

function stream(chunks: ReadonlyArray<string | Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? encoder.encode(c) : c);
      controller.close();
    },
  });
}

async function all(body: ReadableStream<Uint8Array>, opts?: Parameters<typeof readSseEvents>[1]): Promise<SseEvent[]> {
  const out: SseEvent[] = [];
  for await (const e of readSseEvents(body, opts)) out.push(e);
  return out;
}

describe("SseEventParser", () => {
  it("ends lines at LF, CRLF and a lone CR alike", () => {
    const parser = new SseEventParser();
    const events = parser.push("data: one\n\ndata: two\r\n\r\ndata: three\r\rdata: a\ndata: b\r\n\n");
    expect(events.map(e => e.data)).toEqual(["one", "two", "three", "a\nb"]);
  });

  it("keeps a CRLF split across two chunks as one line end", () => {
    const parser = new SseEventParser();
    expect(parser.push("data: x\r")).toEqual([]);
    expect(parser.push("\n\r")).toEqual([{ event: "message", data: "x", id: undefined, retry: undefined }]);
    expect(parser.push("\ndata: y\n\n").map(e => e.data)).toEqual(["y"]);
  });

  it("assembles a field split anywhere, skips comments, and carries the event type, id and retry", () => {
    const parser = new SseEventParser();
    const text = ": keep-alive\nevent: note\nid: 7\nretry: 1500\ndata:{\"a\":1}\n\ndata: next\n\n";
    const events: SseEvent[] = [];
    for (const ch of text) events.push(...parser.push(ch));
    expect(events).toEqual([
      { event: "note", data: "{\"a\":1}", id: "7", retry: 1500 },
      { event: "message", data: "next", id: "7", retry: undefined },
    ]);
  });

  it("dispatches nothing for an event with no data, or one the stream cut off", () => {
    const parser = new SseEventParser();
    expect(parser.push("event: empty\n\nid: 1\n\n")).toEqual([]);
    expect(parser.push("data: unfinished\n")).toEqual([]);
    parser.end();
    expect(parser.push("\n")).toEqual([]);
  });

  it("refuses an event that grows past its cap", () => {
    const parser = new SseEventParser(16);
    expect(() => parser.push("data: " + "x".repeat(32))).toThrow(ReplyTooLarge);
    const lines = new SseEventParser(16);
    expect(() => lines.push("data: 12345678\ndata: 12345678\n")).toThrow(ReplyTooLarge);
  });
});

describe("readSseEvents", () => {
  it("reads events from byte chunks split inside a CRLF and inside a UTF-8 character", async () => {
    const bytes = new TextEncoder().encode("data: café\r\n\r\ndata: ok\r\n\r\n");
    // "é" is bytes 9-10; the first CRLF is 11-12, the second 13-14.
    const split = [bytes.slice(0, 10), bytes.slice(10, 12), bytes.slice(12, 14), bytes.slice(14)];
    expect((await all(stream(split))).map(e => e.data)).toEqual(["café", "ok"]);
  });

  it("hands over a retry or id sent in a block with no data", async () => {
    const got = await all(stream([
      "id: 1\ndata: one\n\n", "retry: 3000\n\n", "id: 2\n\n", ": keep-alive\nid: 3\nretry: 4000\n\n", ": ping\nunknown: x\n\n", "data: two\n\n",
    ]));
    expect(got).toEqual([
      { event: "message", data: "one", id: "1", retry: undefined },
      { event: "message", data: "", id: "1", retry: 3000 },
      { event: "message", data: "", id: "2", retry: undefined },
      { event: "message", data: "", id: "3", retry: 4000 },
      { event: "message", data: "two", id: "3", retry: undefined },
    ]);
  });

  it("gives the next event the retry and id of the data-less blocks that came in the same chunk", async () => {
    expect(await all(stream(["retry: 3000\n\nid: 2\n\ndata: one\n\ndata: two\n\n"]))).toEqual([
      { event: "message", data: "one", id: "2", retry: 3000 },
      { event: "message", data: "two", id: "2", retry: undefined },
    ]);
  });

  it("hands over a retry whose block the stream cut off, but not that block's id", async () => {
    expect(await all(stream(["id: 1\ndata: one\n\n", "id: 2\nretry: 3000\n"]))).toEqual([
      { event: "message", data: "one", id: "1", retry: undefined },
      { event: "message", data: "", id: "1", retry: 3000 },
    ]);
  });

  it("never hands over a data-less block under its own event type", async () => {
    expect(await all(stream(["event: endpoint\nid: 1\n\n"]))).toEqual([{ event: "message", data: "", id: "1", retry: undefined }]);
  });

  it("holds a retry until the stream has sent an event or an id, so a reader does not take its missing id for a cleared one", async () => {
    expect(await all(stream(["retry: 3000\n\n"]))).toEqual([]);
    expect(await all(stream(["retry: 3000\n\n", "data: one\n\n", "retry: 4000\n\n"]))).toEqual([
      { event: "message", data: "one", id: undefined, retry: 3000 },
      { event: "message", data: "", id: undefined, retry: 4000 },
    ]);
  });

  it("stops at the body cap", async () => {
    const body = stream(["data: " + "x".repeat(40) + "\n\n", "data: more\n\n"]);
    await expect(all(body, { maxTotalBytes: 32 })).rejects.toThrow(ReplyTooLarge);
  });
});
