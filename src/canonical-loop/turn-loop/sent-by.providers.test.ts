// The record of who wrote a user row (OpMessageRow.sentBy) is for the gates that
// read what the owner said, never for the model: every provider is sent the same
// bytes with it as without it, joined rows and a mid-turn message included. A new
// provider fails until it is listed.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import { pushInject } from "../../agent-loop/inject-queue.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { markSentBy, sentByOf, type SentBy } from "../../sent-by.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { opConversation } from "../session-conversation.js";
import { readOpMessages } from "../store.js";
import { buildTurnInput } from "./build-input.js";
import { drainInjectsIntoTurn } from "./inject-drain.js";

vi.mock("../../ops/session-bridge.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../ops/session-bridge.js")>(), getSessionForOp: (opId: string) => `sess-${opId}`,
}));

const transport = (input: TurnInput) => canonicalToTransport(input.messages, input.pendingRedirect);
const openaiCompat = (input: TurnInput) => canonicalToChatParam(input.messages, input.pendingRedirect);
const codex = (input: TurnInput) => convertMessagesToInput(
  transport(input).map((m) => ({ role: m.role, content: m.content, tool_call_id: m.toolCallId } as ChatCompletionMessageParam)));
const WIRES: Record<ProviderId, (input: TurnInput) => unknown> = {
  anthropic: transport, "anthropic-api": transport, codex, gemini: (input) => toGeminiContents(transport(input)),
  xai: openaiCompat, openai: openaiCompat, local: openaiCompat, "ollama-cloud": openaiCompat, custom: openaiCompat,
};

let seq = 0;
beforeEach(() => { seq++; });
const opFor = (provider: ProviderId, name: string): Op => ({
  id: `op_sent_by_${process.pid}_${seq}_${name}`, type: "chat_turn", task: "x", lane: "interactive",
  contextPack: { routing: { preferredProvider: provider } },
} as unknown as Op);

const RECORDS: SentBy[] = [{ who: "owner", parts: ["the tests"] }, { who: "button" }, { who: "app" }, { who: "other" }, { who: "owner", heard: true }];
const TEXTS = ["look at the tests", "Go ahead.", "A task ended.", "hello from Sam", "and the docs"];
const chat = (recorded: boolean): ChatCompletionMessageParam[] => [
  ...TEXTS.flatMap((content, i): ChatCompletionMessageParam[] => [markSentBy({ role: "user", content }, recorded ? RECORDS[i] : undefined), { role: "assistant", content: `ok ${i}` }]),
  // Two in a row are joined for the model.
  markSentBy({ role: "user", content: "hey" }, recorded ? { who: "owner" } : undefined),
  markSentBy({ role: "user", content: "pressed" }, recorded ? { who: "button" } : undefined),
  { role: "assistant", content: "yes?" },
];

const withoutIds = (sent: unknown, op: Op) => JSON.stringify(sent).replace(new RegExp(`${op.id}-\\d+-\\d+-[0-9a-f]{6}`, "g"), "ROW");

describe("the record of who wrote a user row never reaches the model", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: is sent the same bytes with it as without it", async (provider) => {
    const send = async (recorded: boolean) => {
      const op = opFor(provider, recorded ? "with" : "none");
      seedOpMessages(op.id, { cleanHistory: sanitizeHistory(chat(recorded)) }, "now this", null, undefined, recorded ? { who: "owner" } : undefined);
      pushInject(`sess-${op.id}`, "make it blue", "inj-1", undefined, undefined, recorded || undefined);
      drainInjectsIntoTurn(op, 1);
      return { op, sent: withoutIds(WIRES[provider](await buildTurnInput(op, 1, null)), op) };
    };
    const recorded = await send(true);
    const plain = await send(false);
    expect(readOpMessages(recorded.op.id).filter((r) => r.role === "user" && r.sentBy)).toHaveLength(8);
    expect(opConversation(recorded.op.id).filter((m) => m.role === "user").map(sentByOf)).toEqual([
      ...RECORDS, { who: "owner", parts: ["hey"] }, { who: "owner" }, { who: "owner" },
    ]);
    expect(recorded.sent).toContain("hey\\npressed");
    expect(recorded.sent).toBe(plain.sent);
    expect(recorded.sent).not.toMatch(/sentBy|"who"/);
  });
});
