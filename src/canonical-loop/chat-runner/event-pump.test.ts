// Event-pump op-stream mapping: marker chunks published by adapters ride the
// same bus as text deltas. The `stopped` marker (degenerate-stream guard)
// must surface as a `stopped` ServerEvent — and never leak into the stream
// lane — while bare/unknown chunks stay dropped (the long-standing consumer
// invariant: forward only non-empty `delta` or `replace:true`).

import { describe, it, expect, vi, beforeEach } from "vitest";

type Listener = (chunk: unknown) => void;
const listeners = new Map<string, Listener>();
type EventListener = (event: { type: string; body?: Record<string, unknown> }) => void;
const eventListeners = new Map<string, EventListener>();

vi.mock("../control-api.js", () => ({
  subscribeOpStream: vi.fn((opId: string, l: Listener) => {
    listeners.set(opId, l);
    return () => listeners.delete(opId);
  }),
  subscribeOpEvents: vi.fn((opId: string, l: EventListener) => {
    eventListeners.set(opId, l);
    return () => eventListeners.delete(opId);
  }),
}));

// One model whose window is still the unloaded placeholder; every other id
// resolves as it really does.
vi.mock("../../context-manager/model-windows.js", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../context-manager/model-windows.js")>();
  return {
    ...mod,
    resolveContextWindow: (model: string) =>
      model === "cold-floor:1b" ? { tokens: 8_192, provenance: "floor" } : mod.resolveContextWindow(model),
  };
});

import { createEventPump } from "./event-pump.js";
import { inTurnOrder } from "../turn-order.js";

beforeEach(() => { listeners.clear(); eventListeners.clear(); });

const abortedEvent = { type: "error", body: { code: "aborted", message: "adapter aborted" } };
const ABORTED_SERVER_EVENT = { type: "error", message: "aborted: adapter aborted" };

/** Resolve to "hung" if `p` has not settled within `ms`. */
function orHung<T>(p: Promise<T>, ms = 50): Promise<T | "hung"> {
  return Promise.race([p, new Promise<"hung">(r => setTimeout(() => r("hung"), ms))]);
}

describe("what a turn does beside its stream (turn-order.ts)", () => {
  const says = (opId: string, delta: string) => listeners.get(opId)!({ delta });
  const deltas = (events: Array<{ type: string }>) => events.map((e) => (e as { delta?: string }).delta);

  it("is done between the words around it, and at once when none wait", async () => {
    const pump = createEventPump("op-order");
    const done: string[] = [];
    says("op-order", "a");
    inTurnOrder("op-order", () => done.push("read"));
    says("op-order", "b");
    expect(deltas((await pump.pull()).events)).toEqual(["a"]);
    expect(done).toEqual([]);
    expect(deltas((await pump.pull()).events)).toEqual(["b"]);
    expect(done).toEqual(["read"]);

    const next = pump.pull(); // the runner waits for more: nothing is ahead
    inTurnOrder("op-order", () => done.push("tool"));
    expect(done).toEqual(["read", "tool"]);
    pump.dispose();
    await next;
  });

  it("a step is told saved after its own words and before the next step's", async () => {
    let saved = 0;
    const pump = createEventPump("op-steps", () => { saved++; });
    says("op-steps", "a");
    eventListeners.get("op-steps")!({ type: "message_appended", body: { turnIdx: 0, role: "assistant" } });
    eventListeners.get("op-steps")!({ type: "turn_committed", body: { turnIdx: 0 } });
    says("op-steps", "b");
    expect(deltas((await pump.pull()).events)).toEqual(["a"]);
    expect(saved).toBe(0);
    expect(deltas((await pump.pull()).events)).toEqual(["b"]);
    expect(saved).toBe(1);
    // One that failed before its message was finished is committed without it.
    eventListeners.get("op-steps")!({ type: "turn_committed", body: { turnIdx: 1 } });
    pump.dispose();
    expect(saved).toBe(1);
  });

  it("is done before the turn is over, and the end is not told while words wait behind it", async () => {
    const pump = createEventPump("op-order-end");
    const done: string[] = [];
    says("op-order-end", "a");
    inTurnOrder("op-order-end", () => { done.push("one"); throw new Error("a listener broke"); });
    says("op-order-end", "b");
    eventListeners.get("op-order-end")!({ type: "state_changed", body: { to: "succeeded" } });
    expect(await pump.pull()).toMatchObject({ terminal: null });
    expect(await pump.pull()).toMatchObject({ events: [{ delta: "b" }], terminal: "succeeded" });
    expect(done).toEqual(["one"]);
    inTurnOrder("op-order-end", () => done.push("two"));
    expect(await pump.pull()).toEqual({ events: [], terminal: "succeeded" });
    expect(done).toEqual(["one", "two"]);
    pump.dispose();
  });

  it("is never lost: a runner that stops early does it as it lets go, and an op with no pump at once", () => {
    const pump = createEventPump("op-order-left");
    const done: string[] = [];
    says("op-order-left", "a");
    inTurnOrder("op-order-left", () => done.push("left"));
    pump.dispose();
    expect(done).toEqual(["left"]);
    inTurnOrder("op-order-left", () => done.push("after"));
    inTurnOrder("op-order-none", () => done.push("none"));
    expect(done).toEqual(["left", "after", "none"]);
  });
});

describe("event pump op-stream mapping", () => {
  it("shows an error written for a person in those words, its code beside them", async () => {
    const pump = createEventPump("op-words");
    eventListeners.get("op-words")!({ type: "error", body: { code: "transport_error", message: "Connection error.", userMessage: "Couldn't reach Ollama. Start it." } });
    eventListeners.get("op-words")!({ type: "error", body: { code: "http_400", message: "bad request" } });
    const { events } = await pump.pull();
    expect(events).toEqual([
      { type: "error", message: "Couldn't reach Ollama. Start it.", code: "transport_error" },
      { type: "error", message: "http_400: bad request" },
    ]);
    pump.dispose();
  });

  it("maps a stopped marker chunk to a `stopped` ServerEvent", async () => {
    const pump = createEventPump("op-1");
    listeners.get("op-1")!({
      stopped: true,
      reason: "Model output degenerated — stream stopped early",
      debug: "tail repetition: trailing 100-char block repeated 3x consecutively",
      firedBy: "stream-guard",
    });
    const { events } = await pump.pull();
    expect(events).toEqual([
      {
        type: "stopped",
        reason: "Model output degenerated — stream stopped early",
        debug: "tail repetition: trailing 100-char block repeated 3x consecutively",
        firedBy: "stream-guard",
      },
    ]);
    pump.dispose();
  });

  it("maps a provider retry marker to a `provider_retry` status event, not text", async () => {
    const pump = createEventPump("op-retry");
    const listener = listeners.get("op-retry")!;
    listener({ providerRetry: { attempt: 2, of: 3, waitMs: 8_000, retryAt: 1_700_000_008_000, reason: "overload", durable: false } });
    listener({ providerRetry: { attempt: "two" } });
    const { events } = await pump.pull();
    expect(events).toEqual([
      { type: "provider_retry", attempt: 2, of: 3, waitMs: 8_000, retryAt: 1_700_000_008_000, reason: "overload", durable: false },
    ]);
    pump.dispose();
  });

  it("maps the provider's own search to the chat's web_search start and end, not text", async () => {
    const pump = createEventPump("op-search");
    const listener = listeners.get("op-search")!;
    listener({ providerSearch: { id: "provider-search-1", args: { query: "mckinney" } } });
    const { events } = await pump.pull();
    expect(events.map((e) => `${e.type} ${(e as { toolName?: string }).toolName}`)).toEqual(["tool_start web_search", "tool_end web_search"]);
    expect(events[0]).toMatchObject({ toolCallId: "provider-search-1", args: { query: "mckinney" } });
    pump.dispose();
  });

  it("carries what a repaired request changed on its `provider_retry` event", async () => {
    const pump = createEventPump("op-repair");
    const listener = listeners.get("op-repair")!;
    const repair = "The model's provider refused an image as too large, so Local Agent X made 1 image smaller, then sent the request again.";
    listener({ providerRetry: { attempt: 2, of: 4, waitMs: 0, retryAt: 1_700_000_000_000, reason: "imageTooLarge", durable: false, repair, repairId: "r-1" } });
    const { events } = await pump.pull();
    expect(events).toEqual([
      { type: "provider_retry", attempt: 2, of: 4, waitMs: 0, retryAt: 1_700_000_000_000, reason: "imageTooLarge", durable: false, repair, repairId: "r-1" },
    ]);
    pump.dispose();
  });

  it("still forwards deltas and drops bare chunks", async () => {
    const pump = createEventPump("op-2");
    const listener = listeners.get("op-2")!;
    listener({ text: "no delta, no replace — must be dropped" });
    listener({ delta: "hello" });
    const { events } = await pump.pull();
    expect(events).toEqual([{ type: "stream", delta: "hello" }]);
    pump.dispose();
  });
});

// The adapter's `aborted` error is held back one event so a following
// deadline_exceeded can replace it with the human notice. The hold must never
// outlive the pump: when `aborted` is the LAST event the op ever emits (the
// worker bails on lease loss / a commit fence and never transitions), nothing
// follows to flush it — pull() hung and dispose() dropped the only error the
// user would ever have seen.
describe("event pump — held `aborted` error", () => {
  it("is delivered on dispose when nothing follows it", async () => {
    const pump = createEventPump("op-3");
    eventListeners.get("op-3")!(abortedEvent);
    pump.dispose();
    const pulled = await orHung(pump.pull());
    expect(pulled).not.toBe("hung");
    expect((pulled as { events: unknown[] }).events).toEqual([ABORTED_SERVER_EVENT]);
  });

  it("resolves a pull() that was already waiting, instead of hanging it forever", async () => {
    const pump = createEventPump("op-4");
    eventListeners.get("op-4")!(abortedEvent);
    const pending = pump.pull(); // nothing queued yet — the hold is the only thing there
    expect(await orHung(pending, 20)).toBe("hung"); // held: a hold IS one event of latency
    pump.dispose();
    const pulled = await orHung(pending);
    expect(pulled).not.toBe("hung");
    expect((pulled as { events: unknown[]; terminal: unknown })).toEqual({ events: [ABORTED_SERVER_EVENT], terminal: null });
  });

  it("is still replaced by the deadline notice when deadline_exceeded follows", async () => {
    const pump = createEventPump("op-5");
    const emit = eventListeners.get("op-5")!;
    emit(abortedEvent);
    emit({ type: "error", body: { code: "deadline_exceeded", message: "maxWallTimeMs=1000", elapsedMs: 60_000 } });
    const { events } = await pump.pull();
    expect(events.map(e => e.type)).toEqual(["stream", "stopped"]);
    expect(events).not.toContainEqual(ABORTED_SERVER_EVENT);
    pump.dispose();
    // Nothing left in the hold to leak on dispose either — and a disposed
    // pump's pull() returns rather than waiting on a bus it left.
    expect(await orHung(pump.pull())).toEqual({ events: [], terminal: null });
  });

  // The deadline is not the only coded cause of an adapter abort: the worker
  // also aborts the adapter on the per-op token ceiling and on an uncaught
  // exception, and emits a coded error for each. Those must REPLACE the held
  // acknowledgement exactly as the deadline does — not be delivered behind it
  // as "aborted" and then the reason.
  it.each(["max_tokens_exceeded", "worker_exception"])("is replaced by a following %s, which is delivered alone", async (code) => {
    const pump = createEventPump(`op-cause-${code}`);
    const emit = eventListeners.get(`op-cause-${code}`)!;
    emit(abortedEvent);
    emit({ type: "error", body: { code, message: `${code} happened` } });
    const { events } = await pump.pull();
    expect(events).toEqual([{ type: "error", message: `${code}: ${code} happened` }]);
    pump.dispose();
    expect(await orHung(pump.pull())).toEqual({ events: [], terminal: null });
  });

  it("is still flushed AHEAD of an unrelated coded error, in order", async () => {
    const pump = createEventPump("op-unrelated");
    const emit = eventListeners.get("op-unrelated")!;
    emit(abortedEvent);
    emit({ type: "error", body: { code: "provider_500", message: "upstream" } });
    const { events } = await pump.pull();
    expect(events).toEqual([ABORTED_SERVER_EVENT, { type: "error", message: "provider_500: upstream" }]);
    pump.dispose();
  });

  it("is flushed unchanged and in order when any other event follows", async () => {
    const pump = createEventPump("op-6");
    const emit = eventListeners.get("op-6")!;
    emit(abortedEvent);
    emit({ type: "state_changed", body: { from: "running", to: "failed" } });
    const pulled = await pump.pull();
    expect(pulled).toEqual({ events: [ABORTED_SERVER_EVENT], terminal: "failed" });
    pump.dispose();
  });
});

describe("event pump — the context meter follows each round", () => {
  it("turns a committed round's prompt count into a context_status", async () => {
    const pump = createEventPump("op-ctx-1");
    eventListeners.get("op-ctx-1")!({
      type: "turn_committed",
      body: { turnIdx: 12, context: { promptTokens: 58_686, model: "qwen3.6:27b", compacted: true } },
    });
    const { events } = await pump.pull();
    expect(events).toHaveLength(1);
    const ev = events[0] as Extract<(typeof events)[number], { type: "context_status" }>;
    expect(ev).toMatchObject({ type: "context_status", usedTokens: 58_686, compacted: true });
    expect(ev.percentage).toBe(Math.round((58_686 / ev.maxTokens) * 100));
    pump.dispose();
  });

  it("emits nothing for a round with no usable prompt count", async () => {
    const pump = createEventPump("op-ctx-2");
    eventListeners.get("op-ctx-2")!({ type: "turn_committed", body: { turnIdx: 0 } });
    expect(await orHung(pump.pull())).toBe("hung");
    pump.dispose();
  });

  // The unloaded-model placeholder (8,192) is not a window: a first cold
  // round sized against it read "395% critical" for a model that then ran at
  // 40,960 (live, 2026-09-28). No meter until a round has a real window.
  it("emits nothing while the model's window is still the unloaded floor", async () => {
    const pump = createEventPump("op-ctx-3");
    eventListeners.get("op-ctx-3")!({
      type: "turn_committed",
      body: { turnIdx: 0, context: { promptTokens: 32_391, model: "cold-floor:1b", compacted: false } },
    });
    expect(await orHung(pump.pull())).toBe("hung");
    pump.dispose();
  });
});
