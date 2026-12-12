import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

// The window as the turn would read it: the floor until the settle runs.
const window = vi.hoisted(() => ({
  current: { tokens: 8_192, provenance: "floor" as string },
  afterSettle: { tokens: 253_952, provenance: "probed" as string },
}));
const settle = vi.hoisted(() => vi.fn(async (_model: string) => { window.current = window.afterSettle; return null; }));
const summarize = vi.hoisted(() => vi.fn(async (_m: unknown[]) => "earlier: the scoreboard runs"));

vi.mock("../../local-runtimes/window-settle.js", () => ({ settleLocalModelWindow: settle }));
vi.mock("../../context-manager/model-windows.js", () => ({ resolveContextWindow: () => window.current }));
vi.mock("../../context-manager/effective-window.js", () => ({ effectiveContextWindow: () => window.current.tokens }));
vi.mock("../../context-manager/compaction.js", () => ({ summarizeOldMessages: summarize }));

const { turnHistory } = await import("./turn-history.js");

const conversation = (n: number) => Array.from({ length: n }, (_, i) =>
  ({ role: i % 2 === 0 ? "user" : "assistant", content: `message ${i} ${"x".repeat(800)}` } as ChatCompletionMessageParam));

beforeEach(() => {
  window.current = { tokens: 8_192, provenance: "floor" };
  window.afterSettle = { tokens: 253_952, provenance: "probed" };
  settle.mockClear();
  summarize.mockClear();
});

describe("turnHistory", () => {
  it("settles a local model's window before sizing the history against it", async () => {
    const out = await turnHistory({ sessionMessages: conversation(60) }, { provider: "local", model: "qwen4:35b" });
    expect(settle).toHaveBeenCalledWith("qwen4:35b");
    // ~12k tokens fit 253,952: nothing summarized, nothing cut.
    expect(summarize).not.toHaveBeenCalled();
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages).toHaveLength(60);
  });

  it("never saves a checkpoint cut against a window still unsettled", async () => {
    window.afterSettle = { tokens: 8_192, provenance: "floor" };
    const out = await turnHistory({ sessionMessages: conversation(60) }, { provider: "local", model: "qwen4:35b" });
    expect(summarize).toHaveBeenCalled();
    expect(out.newCheckpoint).toBeUndefined();
    expect(out.messages[0].role).toBe("system");
  });

  it("treats a declared profile window as a guess too", async () => {
    window.afterSettle = { tokens: 8_000, provenance: "declared" };
    const out = await turnHistory({ sessionMessages: conversation(60) }, { provider: "local", model: "m" });
    expect(out.newCheckpoint).toBeUndefined();
  });

  it("saves a cloud model's checkpoint, with no settle", async () => {
    window.current = { tokens: 8_000, provenance: "exact" };
    const out = await turnHistory({ sessionMessages: conversation(60) }, { provider: "anthropic", model: "claude-x" });
    expect(settle).not.toHaveBeenCalled();
    expect(out.newCheckpoint).toBeDefined();
  });

  it("an explicit history cap skips the window entirely", async () => {
    const out = await turnHistory({ sessionMessages: conversation(20), maxHistory: 5 }, { provider: "local", model: "m" });
    expect(out.messages).toHaveLength(5);
    expect(settle).not.toHaveBeenCalled();
  });
});
