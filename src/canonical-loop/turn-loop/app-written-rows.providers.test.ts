// The mark on a row the app wrote (OpMessageRow.appWritten) is for the gates that
// read what the agent said, never for the model: every provider is sent the same
// bytes with it as without it, a tool turn before the row included. A new provider
// fails until it is listed.
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import { isAppWritten, markAppWritten } from "../../harness-rows.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { opConversation } from "../session-conversation.js";
import { readOpMessages } from "../store.js";
import { buildTurnInput } from "./build-input.js";

const transport = (input: TurnInput) => canonicalToTransport(input.messages, input.pendingRedirect);
const openaiCompat = (input: TurnInput) => canonicalToChatParam(input.messages, input.pendingRedirect);
const codex = (input: TurnInput) => convertMessagesToInput(
  transport(input).map((m) => ({ role: m.role, content: m.content, tool_call_id: m.toolCallId } as ChatCompletionMessageParam)));
const WIRES: Record<ProviderId, (input: TurnInput) => unknown> = {
  anthropic: transport, "anthropic-api": transport, codex, gemini: (input) => toGeminiContents(transport(input)),
  xai: openaiCompat, openai: openaiCompat, local: openaiCompat, "ollama-cloud": openaiCompat, custom: openaiCompat,
};

let seq = 0;
const opFor = (provider: ProviderId): Op => ({
  id: `op_app_written_${process.pid}_${seq++}`, type: "chat_turn", task: "x", lane: "interactive",
  contextPack: { routing: { preferredProvider: provider } },
} as unknown as Op);

const REPORT = "**Agent Scout completed:**\n\nagent/foo looks unused.";
const chat = (report: ChatCompletionMessageParam): ChatCompletionMessageParam[] => [
  { role: "user", content: "look at the branches" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "agent_spawn", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: "ok" },
  { role: "assistant", content: "Scout is on it." },
  report,
  { role: "user", content: "thanks" },
  { ...report },
];

/** The rows' own ids are minted per seed; nothing else may differ. */
const withoutIds = (sent: unknown, op: Op) => JSON.stringify(sent).replace(new RegExp(`${op.id}-\\d+-\\d+-[0-9a-f]{6}`, "g"), "ROW");

describe("the mark on a row the app wrote never reaches the model", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: is sent the same bytes with it as without it", async (provider) => {
    const send = async (report: ChatCompletionMessageParam) => {
      const op = opFor(provider);
      seedOpMessages(op.id, { cleanHistory: sanitizeHistory(chat(report)) }, "yes");
      return { op, sent: withoutIds(WIRES[provider](await buildTurnInput(op, 0, null)), op) };
    };
    const marked = await send(markAppWritten({ role: "assistant", content: REPORT }));
    const plain = await send({ role: "assistant", content: REPORT });

    expect(readOpMessages(marked.op.id).filter((r) => r.appWritten).length).toBe(2);
    expect(opConversation(marked.op.id).filter(isAppWritten).map((m) => m.content)).toEqual([`Scout is on it.\n${REPORT}`, REPORT]);
    expect(opConversation(plain.op.id).filter(isAppWritten)).toEqual([]);
    expect(marked.sent).toContain("agent/foo looks unused.");
    expect(marked.sent).toBe(plain.sent);
    expect(marked.sent).not.toMatch(/appWritten/);
  });
});
