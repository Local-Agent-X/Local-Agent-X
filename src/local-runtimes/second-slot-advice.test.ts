// LAX checks whether a second context of the loaded model fits, from measured
// facts only, and names the one setting to change, once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const GB = 1e9;
const record = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("./context-sizing.js", () => ({
  contextSizingRecord: () => record.value,
  sizingRoot: (b: string) => b,
}));

const { _resetSecondSlotAdviceForTests, secondSlotAdvice } = await import("./second-slot-advice.js");
import type { LocalRuntimeInfo } from "./types.js";

const ollama: LocalRuntimeInfo = {
  kind: "ollama", id: "ollama@127.0.0.1:11434", label: "Ollama", endpoint: { baseUrl: "http://127.0.0.1:11434", origin: "auto" },
  chatBaseUrl: "http://127.0.0.1:11434/v1", models: [], refreshedAt: 0,
};
const loaded = (ctx: number) => async () => ({ models: [{ name: "qwen4:27b", size: 20 * GB, size_vram: 20 * GB, context_length: ctx }] });

beforeEach(() => {
  // 32 GB card, 100 KB of KV cache per token: a 65,536-token context is 6.9 GB with overhead.
  record.value = { gpu: { name: "RTX 5090", totalBytes: 32 * GB, source: "measured" }, kvBytesPerToken: 100_000, numCtx: 65_536 };
});
afterEach(() => _resetSecondSlotAdviceForTests());

describe("a second slot", () => {
  it("that fits beside what every program holds now is advised once, naming the setting", async () => {
    const deps = { ps: loaded(65_536), gpuUsed: async () => 21 * GB, parallel: () => 1 };
    const advice = await secondSlotAdvice(ollama, "qwen4:27b", deps);
    expect(advice).toMatch(/Set OLLAMA_NUM_PARALLEL=2 and restart Ollama/);
    expect(advice).toMatch(/65,536 tokens/);
    expect(await secondSlotAdvice(ollama, "qwen4:27b", deps)).toBeNull();
  });

  it("that does not fit, or is already there, says nothing", async () => {
    expect(await secondSlotAdvice(ollama, "qwen4:27b", { ps: loaded(65_536), gpuUsed: async () => 27 * GB, parallel: () => 1 })).toBeNull();
    expect(await secondSlotAdvice(ollama, "qwen4:27b", { ps: loaded(65_536), gpuUsed: async () => 21 * GB, parallel: () => 2 })).toBeNull();
  });

  it("counts what the model's sliding-window layers hold at any context", async () => {
    const deps = { ps: loaded(65_536), gpuUsed: async () => 21 * GB, parallel: () => 1 };
    record.value = { ...(record.value as object), kvFixedBytes: 2 * GB };
    expect(await secondSlotAdvice(ollama, "qwen4:27b", deps)).toBeNull();
  });

  it("is never advised on a guess: no measured GPU, a model not loaded, an unreadable reading", async () => {
    const fits = { ps: loaded(65_536), gpuUsed: async () => 21 * GB, parallel: () => 1 };
    record.value = { gpu: { name: "M4", totalBytes: 32 * GB, source: "estimated" }, kvBytesPerToken: 100_000 };
    expect(await secondSlotAdvice(ollama, "qwen4:27b", fits)).toBeNull();
    record.value = { gpu: { name: "RTX 5090", totalBytes: 32 * GB, source: "measured" }, kvBytesPerToken: 100_000 };
    expect(await secondSlotAdvice(ollama, "qwen4:27b", { ...fits, ps: async () => ({ models: [] }) })).toBeNull();
    expect(await secondSlotAdvice(ollama, "qwen4:27b", { ...fits, gpuUsed: async () => null })).toBeNull();
  });

  it("LM Studio is not advised on: it gives no KV figure and loads four slots by default", async () => {
    const lmStudio = { ...ollama, kind: "openai-compat" as const, label: "LM Studio" };
    expect(await secondSlotAdvice(lmStudio, "qwen4:27b", { ps: loaded(65_536), gpuUsed: async () => 21 * GB, parallel: () => 1 })).toBeNull();
  });
});
