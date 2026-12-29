// Send now, for a reply that sends nothing: a model reasoning in silence, or
// not begun, on every provider. The adapters look at the queue at each event of
// the stream, and there is none. Every provider is listed with its adapter, so a
// new one fails here until it is covered.
import { afterEach, describe, expect, it, vi } from "vitest";

const silent = vi.hoisted(() => ({ signals: [] as Array<AbortSignal | undefined>, first: [] as unknown[] }));
const transport = {
  async *stream(req: { signal?: AbortSignal }) {
    silent.signals.push(req.signal);
    yield* silent.first;
    await new Promise(() => {});
  },
};
vi.mock("./openai-compat/chat-transport.js", async (original) => ({ ...await original<object>(), chatTransportFor: async () => transport }));
vi.mock("../../providers/tool-capability-probe.js", () => ({ maybeVerifyToolSupport: vi.fn(), noteLiveToolCallEvidence: vi.fn() }));

import { drainInjects, pushInject } from "../../agent-loop/inject-queue.js";
import { interruptStep, whileRunning } from "../../agent-loop/step-interrupt.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import type { Adapter, TurnInput } from "../adapter-contract.js";
import { AnthropicAdapter } from "./anthropic.js";
import { CodexAdapter } from "./codex.js";
import { GeminiNativeAdapter } from "./gemini-native.js";
import { createOpenAICompatAdapter } from "./openai-compat.js";

type Site = "anthropic" | "codex" | "gemini" | "openai-compat";
const PROVIDER_SITES: Record<ProviderId, Site> = {
  anthropic: "anthropic", "anthropic-api": "anthropic", codex: "codex", gemini: "gemini",
  xai: "openai-compat", openai: "openai-compat", local: "openai-compat", "ollama-cloud": "openai-compat", custom: "openai-compat",
};
const SESSION = "sess-send-now";
const common = { transport: transport as never, systemPrompt: "s", sessionId: SESSION };
const ADAPTERS: Record<Site, () => Adapter> = {
  anthropic: () => new AnthropicAdapter({ ...common, model: "claude-opus-5-5" }),
  codex: () => new CodexAdapter({ ...common, model: "gpt-5.5" }),
  gemini: () => new GeminiNativeAdapter({ ...common, model: "gemini-3-pro", apiKey: "k" }),
  "openai-compat": () => createOpenAICompatAdapter({ model: "grok-5", baseURL: "https://api.x.ai/v1", apiKey: "k", systemPrompt: "s", sessionId: SESSION }),
};
const input: TurnInput = {
  opId: "op-send-now", turnIdx: 1, messages: [{ messageId: "u1", role: "user", content: { text: "build the game" } }],
  tools: [{ name: "glob", description: "find", inputSchema: { type: "object" } }],
};
const soon = (ms: number) => new Promise<"still waiting">((r) => setTimeout(() => r("still waiting"), ms));

afterEach(() => { drainInjects(SESSION); silent.signals.length = 0; silent.first = []; });

describe("Send now while the model says nothing", () => {
  it("has an adapter listed for every provider", () => {
    expect(Object.keys(PROVIDER_SITES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  describe.each(Object.keys(ADAPTERS) as Site[])("on %s", (site) => {
    it("ends the reply cleanly, keeps its reasoning and ends the request", async () => {
      silent.first = [{ type: "thinking", delta: "First the map." }];
      const turn = ADAPTERS[site]().runTurn(input, () => {});
      await vi.waitFor(() => expect(silent.signals).toHaveLength(1));
      await soon(30);
      pushInject(SESSION, "stop at the map");
      expect(await Promise.race([turn, soon(150)])).toBe("still waiting");
      expect(interruptStep(SESSION)).toEqual([]);
      const result = await Promise.race([turn, soon(3000)]);
      expect(result).toMatchObject({ terminalReason: "done", cutOffByUser: { thinking: "First the map." } });
      expect(silent.signals.map((s) => s?.aborted)).toEqual([true]);
    });

    it("leaves the reply alone while a call must finish", async () => {
      const over = whileRunning(SESSION, () => "send the parcel");
      const turn = ADAPTERS[site]().runTurn(input, () => {});
      await vi.waitFor(() => expect(silent.signals).toHaveLength(1));
      pushInject(SESSION, "wait");
      expect(interruptStep(SESSION)).toEqual(["send the parcel"]);
      expect(await Promise.race([turn, soon(150)])).toBe("still waiting");
      over();
      interruptStep(SESSION);
      expect(await Promise.race([turn, soon(3000)])).toMatchObject({ terminalReason: "done" });
    });
  });
});
