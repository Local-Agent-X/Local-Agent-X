// Server-sent events, as the HTML standard's event-stream format defines
// them, read from bytes that arrive in chunks of any size. A line ends at CR,
// LF or CRLF, a CRLF may be split across two chunks, a blank line dispatches
// the event, and a line starting with ":" is a comment (a keep-alive). The
// Streamable HTTP transport reads both its reply streams and its listen
// stream through here, and the HTTP+SSE transport its one stream.
//
// Nothing a server sends may grow without bound: an event still being
// assembled (its data plus the unfinished line) is capped, and a reader can
// cap the whole body too. A body read whole is net/capped-body.ts's.

import { ReplyTooLarge } from "../net/capped-body.js";

/** The most a reply body, or one event still being assembled, may hold. */
export const MCP_BODY_CAP_BYTES = 10 * 1024 * 1024;

/** One dispatched event. `id` is the last event id seen so far, as the format carries it forward. */
export interface SseEvent {
  event: string;
  data: string;
  id: string | undefined;
  /** The reconnection time the server asked for, in ms, when this event set one. */
  retry: number | undefined;
}

/** Incremental event-stream parser: push decoded text, take the events it completed. */
export class SseEventParser {
  private line = "";
  private afterCr = false;
  private data: string[] = [];
  private dataLength = 0;
  private eventType = "";
  private lastId: string | undefined;
  private retry: number | undefined;

  constructor(private readonly maxEventChars: number = MCP_BODY_CAP_BYTES) {}

  /** Feeds a decoded chunk; returns every event it completed. Throws ReplyTooLarge past the cap. */
  push(text: string): SseEvent[] {
    const events: SseEvent[] = [];
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      // The LF of a CRLF whose CR ended the previous line (or chunk).
      if (this.afterCr) { this.afterCr = false; if (c === "\n") continue; }
      if (c === "\r" || c === "\n") {
        this.afterCr = c === "\r";
        const event = this.endLine();
        if (event) events.push(event);
        continue;
      }
      this.line += c;
      if (this.line.length + this.dataLength > this.maxEventChars) throw new ReplyTooLarge(this.maxEventChars);
    }
    return events;
  }

  /** The stream ended: an event without its closing blank line is dropped, as the format says. */
  end(): void {
    this.line = "";
    this.resetEvent();
  }

  private endLine(): SseEvent | null {
    const line = this.line;
    this.line = "";
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.data.push(value);
      this.dataLength += value.length + 1;
    } else if (field === "event") {
      this.eventType = value;
    } else if (field === "id") {
      if (!value.includes("\0")) this.lastId = value;
    } else if (field === "retry" && /^\d+$/.test(value)) {
      this.retry = Number(value);
    }
    return null;
  }

  private dispatch(): SseEvent | null {
    const retry = this.retry;
    if (this.data.length === 0) { this.resetEvent(); return null; }
    const event: SseEvent = { event: this.eventType || "message", data: this.data.join("\n"), id: this.lastId, retry };
    this.resetEvent();
    return event;
  }

  private resetEvent(): void {
    this.data = [];
    this.dataLength = 0;
    this.eventType = "";
    this.retry = undefined;
  }
}

/** Options for reading a body. */
export interface SseReadOptions {
  /** Cap on the whole body; unset for a stream meant to stay open (the listen stream). */
  maxTotalBytes?: number;
  /** Cap on one event still being assembled. */
  maxEventChars?: number;
}

/** The events of an event-stream body, as they complete. Throws ReplyTooLarge past a cap. */
export async function* readSseEvents(body: ReadableStream<Uint8Array>, opts: SseReadOptions = {}): AsyncGenerator<SseEvent> {
  const parser = new SseEventParser(opts.maxEventChars);
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (opts.maxTotalBytes !== undefined && total > opts.maxTotalBytes) throw new ReplyTooLarge(opts.maxTotalBytes);
      yield* parser.push(decoder.decode(value, { stream: true }));
    }
    yield* parser.push(decoder.decode());
    parser.end();
  } finally {
    reader.cancel().catch(() => { /* the body is already done or failed */ });
  }
}
