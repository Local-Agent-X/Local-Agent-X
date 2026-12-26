// The model is told what it searched for on its provider's own servers, on
// every provider. Such a search is no tool call, so nothing in the history said
// it had run: a call asked "When did Clint Eastwood die?", the model searched
// and answered, and on each of the next two messages it "corrected" itself
// ("I never actually looked it up") and searched again (2026-12-25). Drives the
// saved chat through the real seam, sanitizeHistory → seedOpMessages →
// buildTurnInput → each provider's own converter. A new provider fails until
// it is listed.
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import { markHarnessRow } from "../../harness-rows.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { replayableReasoning } from "../adapters/row-reasoning.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { appendOpMessage } from "../store.js";
import { buildTurnInput } from "./build-input.js";

const transport = (input: TurnInput) => canonicalToTransport(input.messages, input.pendingRedirect);
const openaiCompat = (input: TurnInput) => canonicalToChatParam(input.messages, input.pendingRedirect);
const codex = (input: TurnInput) => convertMessagesToInput(
  transport(input).map((m) => ({
    role: m.role, content: m.content, tool_call_id: m.toolCallId,
    ...(m.toolCalls ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } })) } : {}),
  } as ChatCompletionMessageParam))) as unknown[];
const WIRES: Record<ProviderId, (input: TurnInput) => unknown[]> = {
  anthropic: transport, "anthropic-api": transport, codex, gemini: (input) => toGeminiContents(transport(input)),
  xai: openaiCompat, openai: openaiCompat, local: openaiCompat, "ollama-cloud": openaiCompat, cerebras: openaiCompat, custom: openaiCompat,
};

let seq = 0;
const opFor = (provider: ProviderId): Op => ({
  id: `op_search_record_${Date.now()}_${seq++}`, type: "voice_turn", task: "x", lane: "interactive",
  contextPack: { routing: { preferredProvider: provider } },
} as unknown as Op);

const EASTWOOD = [
  { role: "user", content: "When did Clint Eastwood die?" },
  markHarnessRow({ role: "user", content: "digest one" }, "digest"),
  { role: "assistant", content: "Let me check that quickly.\n\nHe died on Tuesday.", _webSearches: [{ query: "Clint Eastwood news today" }] },
] as ChatCompletionMessageParam[];

async function nextRequest(provider: ProviderId, history: ChatCompletionMessageParam[], message: string): Promise<TurnInput> {
  const op = opFor(provider);
  seedOpMessages(op.id, { cleanHistory: sanitizeHistory(history) }, message);
  return buildTurnInput(op, 0, null);
}

describe("a search the provider ran, on the next message", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: the request says it ran and for what, between the reply and the user's new words", async (provider) => {
    const wire = WIRES[provider](await nextRequest(provider, EASTWOOD, "How do we get on Android Auto?"));
    const text = JSON.stringify(wire);
    const [reply, record, next] = ["He died on Tuesday.", "Clint Eastwood news today", "How do we get on Android Auto?"].map((s) => text.indexOf(s));
    expect(reply).toBeGreaterThan(-1);
    expect(record).toBeGreaterThan(reply);
    expect(next).toBeGreaterThan(record);
    // The raw field is the app's; no provider knows it.
    expect(text).not.toMatch(/webSearches/);
    // Never as the model's own speech, which it would copy into its next reply (and voice would say aloud).
    const spoken = wire.filter((r) => ["assistant", "model"].includes((r as { role?: string }).role ?? ""));
    expect(JSON.stringify(spoken)).not.toContain("Clint Eastwood news today");
  });

  it.each(PROVIDER_IDS)("%s: a chat that never searched is sent exactly as before", async (provider) => {
    const plain = EASTWOOD.map((m) => { const { _webSearches: _, ...rest } = m as unknown as Record<string, unknown>; return rest as unknown as ChatCompletionMessageParam; });
    expect(JSON.stringify(WIRES[provider](await nextRequest(provider, plain, "ok")))).not.toContain("web lookup");
  });

  it("the user's new message is still the user's row, so the turn it starts is read as theirs", async () => {
    const input = await nextRequest("anthropic", EASTWOOD, "Thank you.");
    const last = input.messages.at(-1)!;
    expect(last.messageId).toMatch(/^um-/);
    expect(last.content).not.toHaveProperty("kind");
    // Adjacent user rows make a Codex-style transport answer with nothing.
    const roles = input.messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "user"]);
  });

  it("two replies merged into one keep both replies' searches", async () => {
    const cut = [
      ...EASTWOOD,
      { role: "assistant", content: "And one more thing.", _webSearches: [{ query: "second search" }] },
    ] as ChatCompletionMessageParam[];
    const text = JSON.stringify(await nextRequest("anthropic", cut, "go on"));
    expect(text).toContain("Clint Eastwood news today");
    expect(text).toContain("second search");
  });
});

describe("a search the provider ran, on the next step of the same turn", () => {
  async function steps(provider: ProviderId): Promise<TurnInput[]> {
    const op = opFor(provider);
    seedOpMessages(op.id, { cleanHistory: [] }, "find a place and show it");
    const inputs: TurnInput[] = [];
    for (let turn = 0; turn < 3; turn++) {
      inputs.push(await buildTurnInput(op, turn, null));
      const row = (n: number, role: "assistant" | "tool_result", content: unknown) => appendOpMessage({
        messageId: `${role}-${op.id}-${turn}-${n}`, opId: op.id, turnIdx: turn, seqInTurn: 10 + n, role, content, createdAt: new Date().toISOString(),
      });
      row(0, "assistant", {
        text: "", toolCalls: [{ id: `a${turn}`, name: "show_card", arguments: "{}" }, { id: `b${turn}`, name: "show_card", arguments: "{}" }],
        webSearches: [{ query: `search ${turn}` }],
        reasoningPayload: { provider: "anthropic", model: "m", data: [`thought ${turn}`] },
      });
      row(1, "tool_result", { toolCallId: `a${turn}`, result: "ok", status: "ok" });
      row(2, "tool_result", { toolCallId: `b${turn}`, result: "ok", status: "ok" });
    }
    inputs.push(await buildTurnInput(op, 3, null));
    return inputs;
  }

  it.each(PROVIDER_IDS)("%s: follows the step's tool results, and each request only grows at the end", async (provider) => {
    const inputs = await steps(provider);
    const roles = inputs[1].messages.map((m) => m.role);
    expect(roles).toEqual(["user", "assistant", "tool_result", "tool_result", "user"]);
    expect(JSON.stringify(inputs[1].messages.at(-1))).toContain("search 0");
    const requests = inputs.map((i) => WIRES[provider](i));
    for (let r = 1; r < requests.length; r++) expect(requests[r].slice(0, requests[r - 1].length), `step ${r}`).toEqual(requests[r - 1]);
  });

  it("does not end the tool loop: the reasoning of every earlier step still goes back", async () => {
    const last = (await steps("anthropic")).at(-1)!;
    expect([...replayableReasoning(last.messages, "anthropic", "m").values()].flat()).toEqual(["thought 0", "thought 1", "thought 2"]);
  });
});
