/**
 * The silence clock on a streaming reply: any kind of data restarts it, and a
 * reply that goes quiet for the whole timeout, or never starts, is abandoned.
 * How a cut reply is reported to the caller is left open here on purpose:
 * these cases hold whether the stream then ends quietly or with an error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamCodexResponse } from "./index.js";
import type { CodexStreamYield } from "./types.js";

/** SILENCE_TIMEOUT_MS inside streamCodexResponse (index.ts), which is not exported. */
const SILENCE_TIMEOUT_MS = 90_000;
/** Between two pieces: under the timeout, while two gaps in a row are over it. */
const GAP_MS = 60_000;

/** The provider's side of one reply, driven by the test. */
function stubReply() {
  let body!: ReadableStreamDefaultController<Uint8Array>;
  let abandoned = false;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { body = controller; },
      cancel() { abandoned = true; },
    });
    init.signal?.addEventListener("abort", () => {
      abandoned = true;
      body.error(init.signal?.reason);
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }));
  return {
    send: (event: Record<string, unknown>) => body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
    close: () => body.close(),
    /** The client let go of the reply: it cancelled the body or aborted the request. */
    abandoned: () => abandoned,
  };
}

/** Reads the whole reply as a caller does. `ended` resolves when the stream finishes or throws. */
function readReply() {
  const events: CodexStreamYield[] = [];
  const errors: unknown[] = [];
  const ended = (async () => {
    try {
      for await (const event of streamCodexResponse({
        token: "made-up-token",
        model: "gpt-6.2-sol",
        messages: [{ role: "user", content: "hi" }],
        systemPrompt: "s",
      })) events.push(event);
    } catch (error) {
      errors.push(error);
    }
  })();
  return { events, errors, ended };
}

function textOf(events: CodexStreamYield[]): string {
  return events.map((e) => (e.type === "text" ? e.delta : "")).join("");
}

const text = (delta: string) => ({ type: "response.output_text.delta", item_id: "msg_1", delta });
const reasoning = (delta: string) => ({ type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta });
const args = (delta: string) => ({ type: "response.function_call_arguments.delta", item_id: "fc_1", delta });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the silence clock on a streaming reply", () => {
  it("never cuts a reply that keeps arriving, whichever kind of data it is", async () => {
    const reply = stubReply();
    const { events, errors, ended } = readReply();
    await vi.advanceTimersByTimeAsync(0);

    // Three of a kind in a row, so each kind alone has to carry the reply past the timeout.
    const pieces = [
      reasoning("Look "), reasoning("it "), reasoning("up."),
      text("Let "), text("me "), text("check."),
      { type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "search" } },
      args('{"q":'), args('"long '), args('query"}'),
      { type: "response.function_call_arguments.done", item_id: "fc_1", call_id: "call_1" },
      { type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } },
    ];
    for (const piece of pieces) {
      await vi.advanceTimersByTimeAsync(GAP_MS);
      expect(reply.abandoned(), `cut before ${JSON.stringify(piece)}`).toBe(false);
      reply.send(piece);
      await vi.advanceTimersByTimeAsync(0);
    }
    reply.close();
    await ended;

    expect(errors).toEqual([]);
    expect(events.map((e) => (e.type === "reasoning_summary" ? e.delta : "")).join("")).toBe("Look it up.");
    expect(textOf(events)).toBe("Let me check.");
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", id: "call_1|fc_1", name: "search", arguments: '{"q":"long query"}' },
    ]);
    expect(events.at(-1)).toMatchObject({ type: "done", responseId: "resp_1", stopReason: "completed" });
  });

  it("abandons a reply that goes quiet, one full timeout after its last piece, and keeps the text it had", async () => {
    const reply = stubReply();
    const { events, ended } = readReply();
    await vi.advanceTimersByTimeAsync(GAP_MS);
    reply.send(text("Half an "));
    reply.send(text("answer"));

    await vi.advanceTimersByTimeAsync(SILENCE_TIMEOUT_MS - 1);
    expect(reply.abandoned()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.abandoned()).toBe(true);

    await ended;
    expect(textOf(events)).toBe("Half an answer");
  });

  it("abandons a reply whose headers arrive and nothing after them", async () => {
    const reply = stubReply();
    const { events, ended } = readReply();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(SILENCE_TIMEOUT_MS - 1);
    expect(reply.abandoned()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(reply.abandoned()).toBe(true);

    await ended;
    expect(textOf(events)).toBe("");
  });
});
