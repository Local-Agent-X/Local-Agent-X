import { describe, it, expect } from "vitest";
import { isServingChat, markServingChat } from "./residency.js";

describe("chat requests in flight per model", () => {
  it("is serving while any request to the model is open, and idle once all end", () => {
    const first = markServingChat("qwen3.6:27b");
    const second = markServingChat("qwen3.6:27b");
    expect(isServingChat("qwen3.6:27b")).toBe(true);
    first();
    expect(isServingChat("qwen3.6:27b")).toBe(true);
    second();
    expect(isServingChat("qwen3.6:27b")).toBe(false);
  });

  it("ending a request twice cannot hide another open request", () => {
    const first = markServingChat("qwen3.6:27b");
    const second = markServingChat("qwen3.6:27b");
    first();
    first();
    expect(isServingChat("qwen3.6:27b")).toBe(true);
    second();
    expect(isServingChat("qwen3.6:27b")).toBe(false);
  });

  it("matches the model across tag spellings and leaves other models idle", () => {
    const end = markServingChat("llama3.2");
    expect(isServingChat("llama3.2:latest")).toBe(true);
    expect(isServingChat("qwen3.6:27b")).toBe(false);
    end();
  });
});

// A build judgment waits for the model instead of skipping (worker parity
// audit, gap 33): it resumes when the last chat request to it ends.
describe("whenChatIdle", () => {
  it("resolves at once for an idle model, and when the last chat request ends for a busy one", async () => {
    const { markServingChat, whenChatIdle } = await import("./residency.js");
    await whenChatIdle("idle-model:1b");
    const endA = markServingChat("busy-model:7b");
    const endB = markServingChat("busy-model:7b");
    let done = false;
    const waiting = whenChatIdle("busy-model:7b").then(() => { done = true; });
    endA();
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    endB();
    await waiting;
    expect(done).toBe(true);
  });

  it("gives up when its caller aborts", async () => {
    const { markServingChat, whenChatIdle } = await import("./residency.js");
    const end = markServingChat("held-model:7b");
    const ac = new AbortController();
    const waiting = whenChatIdle("held-model:7b", ac.signal);
    ac.abort();
    await expect(waiting).rejects.toBeDefined();
    end();
  });
});
