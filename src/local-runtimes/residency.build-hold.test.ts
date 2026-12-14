// A build holds the local models it uses, on Ollama and on an
// OpenAI-compatible runtime (LM Studio), until it ends; chat keeps its own
// timer (owner, 2026-12-14). worker-parity.md chunk 16.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./context-sizing.js", () => ({
  appliedContext: () => undefined,
  ensureContextDecision: async () => null,
}));

import {
  BUILD_HOLD_REUP_MS, beginBuildHold, buildHoldsModel, endBuildHold, endChatModelResidency,
  holdChatModelResidency, noteLocalModelInUse, releaseChatModelResidency, _resetResidencyCache,
  type HeldLocalModel,
} from "./residency.js";

const OLLAMA: HeldLocalModel = { kind: "ollama", base: "http://127.0.0.1:11434", chatBaseUrl: "http://127.0.0.1:11434/v1", model: "qwen3.8:27b" };
const LMSTUDIO: HeldLocalModel = { kind: "openai-compat", base: "http://127.0.0.1:1234", chatBaseUrl: "http://127.0.0.1:1234/v1", model: "google/gemma-4-e4b" };
/** Every local runtime kind is decided: a new kind fails to compile here. */
const HELD_BY: Record<HeldLocalModel["kind"], string> = { ollama: "/api/generate", "openai-compat": "/chat/completions" };

let spy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  vi.useFakeTimers();
  _resetResidencyCache();
  spy = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", spy);
});
afterEach(() => {
  endBuildHold("b1"); endBuildHold("b2"); releaseChatModelResidency();
  vi.useRealTimers(); vi.unstubAllGlobals();
});
const urls = () => spy.mock.calls.map((c) => String(c[0]));

describe("a build's hold on its local models", () => {
  it("re-touches each model it called on its runtime's own wire, until the build ends", async () => {
    beginBuildHold("b1");
    noteLocalModelInUse(OLLAMA);
    noteLocalModelInUse(LMSTUDIO);
    await vi.advanceTimersByTimeAsync(BUILD_HOLD_REUP_MS);
    expect(urls()).toEqual(expect.arrayContaining([`${OLLAMA.base}${HELD_BY.ollama}`, `${LMSTUDIO.chatBaseUrl}${HELD_BY["openai-compat"]}`]));
    const lm = spy.mock.calls.find((c) => String(c[0]).endsWith("/chat/completions"))!;
    expect(JSON.parse(String((lm[1] as RequestInit).body))).toMatchObject({ model: LMSTUDIO.model, max_tokens: 1 });
    expect(JSON.parse(String((lm[1] as RequestInit).body)).ttl).toBeUndefined();

    endBuildHold("b1");
    spy.mockClear();
    await vi.advanceTimersByTimeAsync(BUILD_HOLD_REUP_MS * 3);
    expect(spy).not.toHaveBeenCalled();
    expect(buildHoldsModel(OLLAMA.base, OLLAMA.model)).toBe(false);
  });

  it("holds nothing while no build runs: a chat question leaves the timer as it is", async () => {
    noteLocalModelInUse(LMSTUDIO);
    await vi.advanceTimersByTimeAsync(BUILD_HOLD_REUP_MS * 2);
    expect(urls().some((u) => u.endsWith("/chat/completions"))).toBe(false);
    expect(buildHoldsModel(LMSTUDIO.base, LMSTUDIO.model)).toBe(false);
  });

  it("lasts until the last of two builds ends", async () => {
    beginBuildHold("b1"); beginBuildHold("b2");
    noteLocalModelInUse(OLLAMA);
    endBuildHold("b1");
    expect(buildHoldsModel(OLLAMA.base, OLLAMA.model)).toBe(true);
    endBuildHold("b2");
    expect(buildHoldsModel(OLLAMA.base, OLLAMA.model)).toBe(false);
  });

  it("a chat model switch drops chat's hold but never unloads a model a build is using", async () => {
    holdChatModelResidency(OLLAMA.base, OLLAMA.model);
    beginBuildHold("b1");
    noteLocalModelInUse(OLLAMA);
    spy.mockClear();
    endChatModelResidency();
    await vi.advanceTimersByTimeAsync(0);
    const unloads = spy.mock.calls.filter((c) => String((c[1] as RequestInit | undefined)?.body ?? "").includes('"keep_alive":0'));
    expect(unloads).toEqual([]);
  });
});
