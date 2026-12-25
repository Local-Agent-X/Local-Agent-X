/**
 * The system text a chat sends is the same bytes from one message to the next,
 * on every provider.
 *
 * A provider caches a prompt by prefix and the system text comes before the
 * conversation, so one section in it that changes per message (the clock, the
 * day's log, recalled memory) makes every message read the whole conversation
 * again. Each adapter is therefore handed the prompt's session-stable sections
 * only (local-prompt-split.ts). A new provider fails here until its adapter
 * takes them too.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PreparedAgentRequest } from "../../agent-request/types.js";
import type { RenderedPromptSection } from "../../context/system-prompt-builder.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";

type AdapterOptions = { systemPrompt: string; systemStablePrefixLen?: number };
const built = vi.hoisted(() => ({ options: [] as Array<{ systemPrompt: string; systemStablePrefixLen?: number }> }));
const factory = vi.hoisted(() => (options: { systemPrompt: string; systemStablePrefixLen?: number }) => { built.options.push(options); return {}; });

vi.mock("../runtime.js", () => ({ registerAdapterForOp: (_opId: string, make: () => unknown) => { make(); } }));
vi.mock("../adapters/anthropic.js", () => ({ createAnthropicAdapter: factory }));
vi.mock("../adapters/anthropic-transport.js", () => ({ defaultAnthropicTransport: () => ({}) }));
vi.mock("../adapters/codex.js", () => ({ createCodexAdapter: factory }));
vi.mock("../adapters/gemini-native.js", () => ({ createGeminiNativeAdapter: factory }));
const target = { baseURL: "http://127.0.0.1:1/v1", apiKey: "test-key" };
vi.mock("../adapters/openai-compat.js", () => ({ createOpenAICompatAdapter: factory, resolveOpenAICompatTarget: async () => target }));
vi.mock("../adapters/openai-compat/resolve-target.js", () => ({
  resolveOpenAICompatTarget: async () => target,
  localModelEvidenceForResolvedTarget: () => null,
}));

import { registerAdapterForChat } from "./register-adapter.js";

function section(id: string, text: string, type: "static" | "dynamic"): RenderedPromptSection {
  return { id, label: id, type, policy: "required", text } as unknown as RenderedPromptSection;
}

/** One message's prepared request: the same chat, a later minute, other memories. */
function prepared(provider: ProviderId, clock: string, recalled: string): PreparedAgentRequest {
  const renderedPromptSections = [
    section("core-identity/identity", "You are the agent. ", "static"),
    section("agent-rules", "Rules. ", "static"),
    section("tool-guidance", "Tools. ", "static"),
    section("provider-rider", "Rider. ", "dynamic"),
    section("relevant-memories", recalled, "dynamic"),
    section("context-block-volatile", `<current_datetime>${clock}</current_datetime>`, "dynamic"),
    section("notifications", `A job finished at ${clock}. `, "dynamic"),
  ];
  return {
    provider,
    model: provider === "local" ? "qwen3.8:27b" : "m",
    apiKey: "test-key",
    systemPrompt: renderedPromptSections.map((s) => s.text).join(""),
    renderedPromptSections,
  } as unknown as PreparedAgentRequest;
}

beforeEach(() => { built.options.length = 0; });

describe("registerAdapterForChat", () => {
  it.each([...PROVIDER_IDS])("%s: two messages of one chat send the same system text, with nothing per-message in it", async (provider) => {
    const sessionId = `s-register-${provider}`;
    await registerAdapterForChat("op-1", prepared(provider, "09:00", "The user likes tea. "), sessionId);
    await registerAdapterForChat("op-2", prepared(provider, "09:06", "The user has a pothos. "), sessionId);
    const [first, second] = built.options as AdapterOptions[];
    expect(first.systemPrompt).toBe("You are the agent. Rules. Tools. Rider. ");
    expect(second.systemPrompt).toBe(first.systemPrompt);
  });

  // Claude marks how much of the system text never changes. The mark is a
  // length into the text the adapter is handed, so it is measured on that text.
  it.each(["anthropic", "anthropic-api"] as const)("%s: the never-changing block is measured on the text sent", async (provider) => {
    await registerAdapterForChat("op-1", prepared(provider, "09:00", "x"), `s-len-${provider}`);
    const [sent] = built.options as AdapterOptions[];
    expect(sent.systemPrompt.slice(0, sent.systemStablePrefixLen)).toBe("You are the agent. Rules. ");
  });
});
