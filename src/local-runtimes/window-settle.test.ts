import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: string[] = [];
const state: { runtime: unknown; cache: unknown[] | null; afterRefresh: unknown } = { runtime: null, cache: [], afterRefresh: null };

vi.mock("./cache.js", () => ({
  getRuntimeForModel: () => state.runtime,
  getLocalRuntimes: () => state.cache,
  refreshLocalRuntimes: async () => { calls.push("refresh"); state.runtime = state.afterRefresh; state.cache = []; },
  reprobeLocalModelWindow: async (base: string, model: string) => { calls.push(`reprobe ${base} ${model}`); return null; },
}));
vi.mock("./context-sizing.js", () => ({
  ensureContextDecision: async (base: string, model: string, opts: { waitMs: number }) => {
    calls.push(`decide ${base} ${model} ${opts.waitMs}`);
    return null;
  },
}));

const { settleLocalModelWindow, CONTEXT_DECISION_WAIT_MS } = await import("./window-settle.js");

const ollama = { kind: "ollama", endpoint: { baseUrl: "http://127.0.0.1:11434" }, chatBaseUrl: "http://127.0.0.1:11434/v1" };
const lmStudio = { kind: "openai-compat", endpoint: { baseUrl: "http://127.0.0.1:1234" }, chatBaseUrl: "http://127.0.0.1:1234/v1" };

beforeEach(() => {
  calls.length = 0;
  state.runtime = null;
  state.cache = [];
  state.afterRefresh = null;
});

describe("settleLocalModelWindow", () => {
  it("decides an Ollama model's context, then re-probes, and returns its runtime", async () => {
    state.runtime = ollama;
    expect(await settleLocalModelWindow("qwen4:35b")).toBe(ollama);
    expect(calls).toEqual([
      `decide http://127.0.0.1:11434 qwen4:35b ${CONTEXT_DECISION_WAIT_MS}`,
      "reprobe http://127.0.0.1:11434/v1 qwen4:35b",
    ]);
  });

  it("re-probes a non-Ollama runtime without a sizing decision", async () => {
    state.runtime = lmStudio;
    expect(await settleLocalModelWindow("gemma")).toBe(lmStudio);
    expect(calls).toEqual(["reprobe http://127.0.0.1:1234/v1 gemma"]);
  });

  it("sweeps once when the runtime cache was never populated (boot race)", async () => {
    state.cache = null;
    state.afterRefresh = ollama;
    expect(await settleLocalModelWindow("qwen4:35b")).toBe(ollama);
    expect(calls[0]).toBe("refresh");
  });

  it("returns null and touches nothing when no runtime serves the model", async () => {
    expect(await settleLocalModelWindow("not-local")).toBeNull();
    expect(calls).toEqual([]);
  });
});
