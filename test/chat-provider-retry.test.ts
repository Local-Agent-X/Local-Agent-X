// @vitest-environment happy-dom
//
// The provider refused a request before any answer and the server will send
// it again: the turn's status line says so and counts down, then gives way to
// the answer. Loads the real browser scripts (classic script tags) the way
// test/chat-activity-header-visibility.test.ts does.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const g = globalThis as unknown as Record<string, unknown>;

type Notice = { attempt: number; of: number; retryAt: number; durable: boolean; opId?: string | null; reason?: string };
type Sub = (sessionId: string, entry: Record<string, unknown> | null, event: Record<string, unknown> | null) => void;

const load = <T>(file: string, ret: string): T => {
  const src = readFileSync(join(here, "../public/js/" + file), "utf8");
  // eslint-disable-next-line no-new-func
  return new Function(`${src}; return ${ret};`)() as T;
};

let subs: Sub[];
let text: (n: Notice | null, now: number) => string;
let renderTurnNow: (toolEvents: unknown[], turn: Record<string, unknown> | null) => HTMLElement | null;

beforeEach(() => {
  subs = [];
  g.ChatStreamStore = { subscribeAll: (cb: Sub) => { subs.push(cb); return () => {}; } };
  text = load<typeof text>("chat-provider-retry.js", "window.providerRetryText");
  g.providerRetryText = text;
  g.toolSummary = (name: string) => name;
  renderTurnNow = load<{ renderTurnNow: typeof renderTurnNow }>("chat-turn-flow.js", "{ renderTurnNow }").renderTurnNow;
});

const feed = (entry: Record<string, unknown>, event: Record<string, unknown>) => { for (const s of subs) s("s1", entry, event); };

describe("the provider retry line", () => {
  it("words the in-call retry and the parked turn, counting down to now", () => {
    const now = 1_000_000;
    expect(text({ attempt: 2, of: 3, retryAt: now + 8_000, durable: false }, now)).toBe("Provider busy, retrying in 8 s (attempt 2/3)");
    expect(text({ attempt: 2, of: 3, retryAt: now + 30_000, durable: true }, now)).toBe("Provider unavailable, retrying in 30 s (2/3). Press Stop to cancel");
    expect(text({ attempt: 3, of: 3, retryAt: now - 1, durable: false }, now)).toBe("Provider busy, retrying now (attempt 3/3)");
  });

  // A rate limit is waited until it lifts (provider-recovery-ladder.ts): hours,
  // on a subscription's window. "retrying in 12540 s (1/0)" is not a line.
  it("words a rate-limit wait at the size a person reads it, with when it ends and no count of tries", () => {
    const now = new Date(2026, 11, 24, 2, 44, 0).getTime();
    const waiting = (ms: number) => text({ attempt: 1, of: 0, retryAt: now + ms, durable: true, reason: "rateLimit" }, now);
    expect(waiting(45_000)).toBe("Rate limit reached, trying again in 45 s. Press Stop to cancel");
    expect(waiting(5 * 60_000)).toBe("Rate limit reached, trying again in 5 min. Press Stop to cancel");
    const at = new Date(now + 209 * 60_000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    expect(waiting(209 * 60_000)).toBe(`Rate limit reached, trying again in 3 h 29 min (at ${at}). Press Stop to cancel`);
    expect(waiting(180 * 60_000)).toMatch(/^Rate limit reached, trying again in 3 h \(at /);
    expect(waiting(-1)).toBe("Rate limit reached, trying again now");
    // The model call's own quick retry of a 429 keeps the short line.
    expect(text({ attempt: 2, of: 3, retryAt: now + 2_000, durable: false, reason: "rateLimit" }, now)).toBe("Provider busy, retrying in 2 s (attempt 2/3)");
  });

  it("words a wait for the connection as one, with the next try and no count", () => {
    const now = 1_000_000;
    const waiting = (ms: number) => text({ attempt: 9, of: 0, retryAt: now + ms, durable: true, reason: "connection" }, now);
    expect(waiting(15_000)).toBe("No connection, waiting for it to come back. Trying again in 15 s. Press Stop to cancel");
    expect(waiting(180_000)).toBe("No connection, waiting for it to come back. Trying again in 3 min. Press Stop to cancel");
    expect(waiting(-1)).toBe("No connection, trying again now");
  });

  it("a chat waiting for this machine's GPU says what it waits for, with no countdown", () => {
    const now = 1_000_000;
    const entry: Record<string, unknown> = {};
    feed(entry, { type: "provider_retry", attempt: 1, of: 1, waitMs: 0, retryAt: now, reason: "local_gpu_busy_build", durable: false });
    expect(text(entry._providerRetry as Notice, now)).toBe("Waiting for the build's current model call to finish");
    expect(text({ attempt: 1, of: 1, retryAt: now, durable: false, reason: "local_gpu_busy" }, now)).toBe("Waiting for the local model to finish another reply");
    expect(text({ attempt: 1, of: 1, retryAt: now, durable: false, reason: "local_model_reading" }, now)).toBe("The local model is still reading the conversation");
  });

  it("parks the notice on the turn's entry and drops it when the answer starts", () => {
    const entry: Record<string, unknown> = { opId: "op-1" };
    feed(entry, { type: "provider_retry", attempt: 2, of: 3, waitMs: 8_000, retryAt: 5_000, reason: "overload", durable: false });
    expect(entry._providerRetry).toMatchObject({ attempt: 2, of: 3, durable: false, opId: "op-1" });
    feed(entry, { type: "op_heartbeat" });
    expect(entry._providerRetry).not.toBeNull();
    feed(entry, { type: "stream", delta: "Hello" });
    expect(entry._providerRetry).toBeNull();
  });

  it("ends the countdown waitMs after the event arrived, on this page's clock, whatever the server's retryAt says", () => {
    const entry: Record<string, unknown> = { opId: "op-1" };
    const before = Date.now();
    // A server clock an hour ahead of this page's.
    feed(entry, { type: "provider_retry", attempt: 1, of: 3, waitMs: 30_000, retryAt: before + 3_600_000, reason: "overload", durable: true });
    const retryAt = (entry._providerRetry as Notice).retryAt;
    expect(retryAt).toBeGreaterThanOrEqual(before + 30_000);
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 30_000);
  });

  it("keeps the latest notice of the turn across re-renders, and drops it when another turn starts", () => {
    const entry: Record<string, unknown> = { opId: "op-1" };
    feed(entry, { type: "provider_retry", attempt: 1, of: 3, waitMs: 15_000, reason: "overload", durable: true });
    feed(entry, { type: "provider_retry", attempt: 2, of: 3, waitMs: 30_000, reason: "overload", durable: true });
    const render = () => renderTurnNow([], { live: true, startedMs: Date.now(), retry: entry._providerRetry })?.querySelector(".turn-now-what")?.textContent;
    expect(render()).toMatch(/^Provider unavailable, retrying in (29|30) s \(2\/3\)/);
    expect(render()).toMatch(/^Provider unavailable, retrying in (29|30) s \(2\/3\)/);
    // The same turn announced again (its parked op relaunched) keeps the line.
    feed(entry, { type: "chat_op_started", opId: "op-1" });
    expect(entry._providerRetry).not.toBeNull();
    feed(entry, { type: "chat_op_started", opId: "op-2" });
    expect(entry._providerRetry).toBeNull();
  });

  it("is what the live status line says while the turn waits", () => {
    const retryAt = Date.now() + 30_000;
    const line = renderTurnNow([], { live: true, startedMs: Date.now(), retry: { attempt: 2, of: 3, retryAt, durable: true } });
    const what = line?.querySelector(".turn-now-what");
    expect(what?.textContent).toMatch(/^Provider unavailable, retrying in (29|30) s \(2\/3\)\. Press Stop to cancel$/);
    expect(JSON.parse((what as HTMLElement).dataset.retry ?? "null")).toMatchObject({ attempt: 2, durable: true });
  });
});
