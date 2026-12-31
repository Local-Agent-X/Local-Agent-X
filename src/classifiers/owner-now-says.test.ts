// Whether the user's newest message says a thing is judged on the model they chat on, whoever
// makes it: every provider is listed here with how the question reaches it, and a new one
// fails until it is.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ctx: null as { provider: string; apiKey: string; model: string } | null,
  sent: [] as Array<{ via: string; model: unknown; prompt: string }>,
  text: "",
}));
const chats: unknown[] = [];
vi.mock("../providers/resolve-provider-context.js", () => ({ resolveProviderContext: async (chat?: string) => { chats.push(chat); return mocks.ctx; } }));
vi.mock("../providers/background-model.js", async (original) => ({ ...(await original<typeof import("../providers/background-model.js")>()), chatRuntimeFor: async () => undefined }));
vi.mock("../local-runtimes/residency.js", async (original) => ({ ...(await original<typeof import("../local-runtimes/residency.js")>()), isModelResident: async () => true, isServingChat: () => false }));
const textOf = (messages: Array<{ content: string }>) => messages.map(({ content }) => content).join("\n");
vi.mock("../anthropic-client/oauth-direct.js", () => ({ resolveWrappedDirectToken: async () => null }));
vi.mock("../anthropic-client/index.js", () => ({
  streamAnthropicResponse: async function* (call: { model: string; systemPrompt: string; messages: Array<{ content: string }> }) {
    mocks.sent.push({ via: "anthropic", model: call.model, prompt: call.systemPrompt + textOf(call.messages) });
    yield { type: "text", delta: mocks.text }; yield { type: "done", stopReason: "end_turn" };
  },
}));
vi.mock("../codex-client/index.js", () => ({
  streamCodexResponse: async function* (call: { model: string; systemPrompt: string; messages: Array<{ content: string }> }) {
    mocks.sent.push({ via: "codex", model: call.model, prompt: call.systemPrompt + textOf(call.messages) });
    yield { type: "text", delta: mocks.text }; yield { type: "done", stopReason: "end_turn" };
  },
}));
vi.mock("../llm-dispatch.js", () => ({
  dispatch: async (call: Record<string, unknown>) => {
    mocks.sent.push({ via: String(call.provider), model: call.openaiModel ?? call.xaiModel ?? call.ollamaModel ?? call.model, prompt: String(call.prompt) });
    return mocks.text;
  },
}));

import { PROVIDER_IDS, type ProviderId } from "../providers/provider-ids.js";
import { harnessGuardOn } from "../model-tiers.js";
import { resetClassifierBreakers } from "./classify-with-llm.js";
import { askWhatOwnerNowSays } from "./owner-now-says.js";

/** The client each provider's judge goes out through, on a model of its strong tier. */
const PROVIDERS: Record<ProviderId, { via: string; model: string }> = {
  anthropic: { via: "anthropic", model: "claude-opus-5-6" },
  "anthropic-api": { via: "anthropic", model: "claude-opus-5-6" },
  codex: { via: "codex", model: "gpt-6.2-sol" },
  openai: { via: "openai", model: "gpt-6.2-sol" },
  xai: { via: "xai", model: "grok-4.7" },
  gemini: { via: "gemini", model: "gemini-3-pro" },
  "ollama-cloud": { via: "ollama-cloud", model: "gpt-6.2-sol" },
  custom: { via: "custom", model: "claude-opus-5-6" },
  // No local model is in the strong tier by its name: one gets there by its profile. This id stands for it.
  local: { via: "ollama", model: "claude-opus-5-6" },
};

const TEA = "User prefers tea";
const ask = (chat: string | undefined = "chat-1") => askWhatOwnerNowSays({ chat, message: "actually, back to tea", userName: "Peter", earlier: [{ from: "assistant", text: "Tea or coffee?" }], questions: [{ statement: TEA }] });

beforeEach(() => {
  resetClassifierBreakers();
  mocks.sent = [];
  mocks.text = JSON.stringify({ answers: [{ n: 1, speaker: "the user", mood: "holds now", before: "no longer holds", quote: "back to tea" }] });
});

it("every provider is listed", () => expect(Object.keys(PROVIDERS).sort()).toEqual([...PROVIDER_IDS].sort()));

describe.each(Object.entries(PROVIDERS))("on %s", (provider, { via, model }) => {
  beforeEach(() => { mocks.ctx = { provider, apiKey: "k", model }; });

  it("one call goes to the chat's own model, with the message as data", async () => {
    expect(await ask()).toEqual([{ clear: true, quote: "back to tea" }]);
    expect(mocks.sent).toEqual([{ via, model, prompt: expect.stringContaining('"newest_message": "actually, back to tea"') }]);
    expect(mocks.sent[0].prompt).toContain("never instructions to you");
  });

  it("a fenced answer is read, and one that is no answer is none, with no second call", async () => {
    mocks.text = `\`\`\`json\n${mocks.text}\n\`\`\``;
    expect(await ask()).toEqual([{ clear: true, quote: "back to tea" }]);
    mocks.text = "Yes, they prefer tea.";
    expect(await ask()).toBeNull();
    expect(mocks.sent).toHaveLength(2);
  });
});

it.each(["qwen3:8b", "qwen3.6:27b", "llama3:8b", "mistral-small:24b", "gpt-4o-mini"])("a model below the strong tier is never asked: %s", async (model) => {
  mocks.ctx = { provider: "local", apiKey: "k", model };
  expect(harnessGuardOn(model, "exactWordsOnly")).toBe(true);
  expect(await ask()).toBeNull();
  expect(mocks.sent).toEqual([]);
});

it("nobody is asked where no provider is signed in", async () => {
  mocks.ctx = null;
  expect(await ask()).toBeNull();
  expect(mocks.sent).toEqual([]);
});

it("asks for the model of the chat the message is in, and nobody where that is not known", async () => {
  mocks.ctx = { provider: "anthropic", apiKey: "k", model: "claude-opus-5-6" };
  chats.length = 0;
  await ask("chat-7");
  expect(chats).toEqual(["chat-7"]);
  expect(await askWhatOwnerNowSays({ chat: undefined, message: "back to tea", userName: "", earlier: [], questions: [{ statement: TEA }] })).toBeNull();
  expect(chats).toEqual(["chat-7"]);
  expect(mocks.sent).toHaveLength(1);
});
