// The ids a message was sent under (OpMessageRow.sentIds) are for the device that
// sent it, never for the model. Every provider's request is built from one place,
// buildTurnInput, which copies a row's fields by name; this drives the real rows (the
// seeded message, a mid-turn one, and the next turn's replay of both) through it and
// then through each provider's own converter. A new provider fails until it is listed.
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import { trackOpForSession } from "../../ops/session-bridge.js";
import { pushInject } from "../../agent-loop/inject-queue.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { sanitizeHistory } from "../../providers/sanitize.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import { recordMessageProvenance } from "../../memory/session-message-provenance.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { opMessageRowToChatParam } from "../chat-runner/message-convert.js";
import { seedOpMessages } from "../chat-runner/seed-messages.js";
import { readOpMessages } from "../store.js";
import { buildTurnInput } from "./build-input.js";
import { drainInjectsIntoTurn } from "./inject-drain.js";

const transport = (input: TurnInput) => canonicalToTransport(input.messages, input.pendingRedirect);
const openaiCompat = (input: TurnInput) => canonicalToChatParam(input.messages, input.pendingRedirect);
const codex = (input: TurnInput) => convertMessagesToInput(
  transport(input).map((m) => ({ role: m.role, content: m.content, tool_call_id: m.toolCallId } as ChatCompletionMessageParam)));
const WIRES: Record<ProviderId, (input: TurnInput) => unknown> = {
  anthropic: transport, "anthropic-api": transport, codex, gemini: (input) => toGeminiContents(transport(input)),
  xai: openaiCompat, openai: openaiCompat, local: openaiCompat, "ollama-cloud": openaiCompat, cerebras: openaiCompat, custom: openaiCompat,
};
const IDS = /cid-first|inj-second|cid-j1|inj-j2|sentIds|clientMessageId|injectId|joinedMessageIds/;

let seq = 0;
const opFor = (provider: ProviderId): Op => ({
  id: `op_sent_ids_${Date.now()}_${seq++}`, type: "chat_turn", task: "x", lane: "interactive",
  contextPack: { routing: { preferredProvider: provider } },
} as unknown as Op);

describe("the ids a message was sent under never reach the model", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: not in this turn's request, nor in the next turn's", async (provider) => {
    const op = opFor(provider);
    const session = `sess-${op.id}`;
    trackOpForSession(op.id, session, "x");
    seedOpMessages(op.id, { cleanHistory: [] }, "make it red", null, { clientMessageId: "cid-first" });
    pushInject(session, "no, blue", "inj-second");
    drainInjectsIntoTurn(op, 1);
    const rows = readOpMessages(op.id);
    expect(rows.map((r) => r.sentIds)).toEqual([{ clientMessageId: "cid-first" }, { injectId: "inj-second" }]);

    const input = await buildTurnInput(op, 1, null);
    const sent = JSON.stringify(WIRES[provider](input));
    expect(sent).toContain("make it red");
    expect(sent).toContain("no, blue");
    expect(sent).not.toMatch(IDS);
    expect(JSON.stringify(input)).not.toMatch(IDS);

    // A message made of several that were waiting, which starts a turn of its own.
    const joined = opFor(provider);
    const joinedIds = { joinedMessageIds: ["cid-j1", "inj-j2"] };
    seedOpMessages(joined.id, { cleanHistory: [] }, "one\n\ntwo", null, joinedIds);
    const [joinedRow] = readOpMessages(joined.id);
    expect(joinedRow.sentIds).toEqual(joinedIds);
    const joinedSent = JSON.stringify(WIRES[provider](await buildTurnInput(joined, 0, null)));
    expect(joinedSent).toContain("two");
    expect(joinedSent).not.toMatch(IDS);
    rows.push(joinedRow);

    // The next turn starts from the chat as saved: the rows' messages, ids beside them.
    const saved = rows.map((row) => {
      const message = opMessageRowToChatParam(row)!;
      recordMessageProvenance(message, { id: row.messageId, sentIds: row.sentIds });
      return message;
    });
    expect(JSON.stringify(saved)).not.toMatch(IDS);
    const next = opFor(provider);
    seedOpMessages(next.id, { cleanHistory: sanitizeHistory(saved as Parameters<typeof sanitizeHistory>[0]) }, "and bigger");
    const again = JSON.stringify(WIRES[provider](await buildTurnInput(next, 0, null)));
    expect(again).toContain("make it red");
    expect(again).not.toMatch(IDS);
  });
});
