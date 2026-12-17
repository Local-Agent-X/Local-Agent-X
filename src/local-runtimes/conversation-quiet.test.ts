// A side call on a local model replaced the conversation's cached prompt, and
// the next voice turn on qwen4 waited 50 s instead of 0.3 s (2026-12-16).
import { describe, expect, it } from "vitest";
import { MAX_SIDE_CALL_HOLD_MS, CONVERSATION_QUIET_MS, runAsSideWork, whenConversationQuiet, type QuietDeps } from "./conversation-quiet.js";

function clock(o: Partial<{ ended: number | null; serving: boolean; sideWork: boolean }> = {}) {
  let now = 1_000_000;
  const slept: number[] = [];
  const deps: QuietDeps = {
    now: () => now,
    sleep: async (ms) => { slept.push(ms); now += ms; },
    serving: () => o.serving ?? false,
    lastEnded: () => (o.ended === undefined ? null : o.ended),
    sideWork: () => o.sideWork ?? true,
  };
  return { deps, slept, at: (ms: number) => now - ms, advance: (ms: number) => { now += ms; } };
}

describe("side work waits for the conversation to go quiet", () => {
  it("holds a call made right after a chat request until the model has been quiet CONVERSATION_QUIET_MS", async () => {
    const c = clock();
    const ended = c.at(10_000);
    const d = { ...c.deps, lastEnded: () => ended };
    const waited = await whenConversationQuiet("qwen4", 1, undefined, d);
    expect(waited).toBe(CONVERSATION_QUIET_MS - 10_000);
  });

  it("runs at once unless it is side work: someone may be waiting on it", async () => {
    const c = clock({ sideWork: false, ended: 1_000_000 });
    expect(await whenConversationQuiet("qwen4", 1, undefined, c.deps)).toBe(0);
    expect(c.slept).toEqual([]);
  });

  it("runs at once on a runtime with a slot to spare, or a model no chat has used", async () => {
    const spare = clock({ ended: 1_000_000 });
    expect(await whenConversationQuiet("qwen4", 2, undefined, spare.deps)).toBe(0);
    const unused = clock({ ended: null });
    expect(await whenConversationQuiet("qwen4", 1, undefined, unused.deps)).toBe(0);
  });

  it("runs at once when the conversation already went quiet", async () => {
    const c = clock();
    const ended = c.at(CONVERSATION_QUIET_MS + 1);
    const d = { ...c.deps, lastEnded: () => ended };
    expect(await whenConversationQuiet("qwen4", 1, undefined, d)).toBe(0);
  });

  it("keeps waiting while a new turn is streaming, then stops at MAX_SIDE_CALL_HOLD_MS", async () => {
    const c = clock({ serving: true });
    const waited = await whenConversationQuiet("qwen4", 1, undefined, c.deps);
    expect(waited).toBe(MAX_SIDE_CALL_HOLD_MS);
  });

  it("stops holding when its signal aborts", async () => {
    const c = clock({ serving: true });
    const ac = new AbortController();
    const d = { ...c.deps, sleep: async (ms: number) => { c.advance(ms); ac.abort(); } };
    expect(await whenConversationQuiet("qwen4", 1, ac.signal, d)).toBe(CONVERSATION_QUIET_MS);
  });
});

describe("runAsSideWork", () => {
  it("marks the work it runs, and what that work awaits, and nothing outside it", async () => {
    const seen: number[] = [];
    const quietFor = (): Promise<number> => {
      const c = clock({ ended: 1_000_000 });
      return whenConversationQuiet("qwen4", 1, undefined, {
        now: c.deps.now, lastEnded: c.deps.lastEnded, serving: c.deps.serving,
        sleep: async (ms) => { seen.push(ms); await c.deps.sleep(ms); },
      });
    };
    await quietFor();
    expect(seen).toEqual([]);
    await runAsSideWork(async () => { await Promise.resolve(); await quietFor(); });
    expect(seen.length).toBe(1);
  });
});
