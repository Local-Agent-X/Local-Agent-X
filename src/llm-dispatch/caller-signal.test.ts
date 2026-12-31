// A one-shot call its caller gives up leaves the local runtime at once, so the
// message that comes next does not queue behind it, and says nothing about
// whether the classifier works.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ctx = vi.hoisted(() => ({ provider: "local", apiKey: "ollama", model: "qwen" }));
const runtime = vi.hoisted(() => ({ kind: "ollama" as "ollama" | "openai-compat", endpointBaseUrl: "http://127.0.0.1:9", chatBaseUrl: "http://127.0.0.1:9/v1" }));
vi.mock("../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async () => ctx }));
vi.mock("../providers/background-model.js", () => ({ chatRuntimeFor: async () => runtime, resolveBackgroundModel: vi.fn() }));

import { BREAKER_COOLDOWN_MS, classifyWithLLM, resetClassifierBreakers } from "../classifiers/classify-with-llm.js";

let sent: AbortSignal[] = [];
let answer = false;
beforeEach(() => {
  sent = [];
  answer = false;
  resetClassifierBreakers();
  vi.stubGlobal("fetch", vi.fn((url: unknown, init?: RequestInit) => {
    if (String(url).endsWith("/api/ps")) return Promise.resolve(new Response(JSON.stringify({ models: [] })));
    const signal = init!.signal!;
    sent.push(signal);
    if (answer) return Promise.resolve(new Response(JSON.stringify({ response: "fine", choices: [{ message: { content: "fine" } }] })));
    return new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason as Error);
      signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
    });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); resetClassifierBreakers(); });

const ask = (signal?: AbortSignal) => classifyWithLLM<string>({
  category: "compaction", role: "review", systemPrompt: "s", userPrompt: "u", timeoutMs: 30_000, parse: (raw) => raw, signal,
});

describe("a local call its caller gives up", () => {
  it.each(["ollama", "openai-compat"] as const)("is dropped at the runtime (%s), and never opens the classifier breaker", async (kind) => {
    runtime.kind = kind;
    for (let i = 1; i <= 4; i++) {
      const stop = new AbortController();
      const asked = ask(stop.signal);
      await vi.waitFor(() => expect(sent).toHaveLength(i));
      stop.abort();
      expect(await asked).toBeNull();
      expect(sent[i - 1].aborted).toBe(true);
    }
    answer = true;
    expect(await ask(), `no ${BREAKER_COOLDOWN_MS / 1000}s pause for calls nobody waited for`).toBe("fine");
  });

  it("given up already: nothing is sent", async () => {
    expect(await ask(AbortSignal.abort())).toBeNull();
    expect(sent).toHaveLength(0);
  });
});
