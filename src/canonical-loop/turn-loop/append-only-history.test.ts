/**
 * Every step of a tool loop sends the last step's request unchanged, then the
 * rows new since, on every provider. Claude reads a replayed thinking block
 * only behind the exact rows it was written after: one row dropped or changed
 * in front of it and the API leaves the block out without an error
 * (2026-12-21, digest-row.ts). Codex, Gemini and the prefix caches of the rest
 * depend on the same thing.
 *
 * Drives the real per-round seam: writeDigestRow → buildTurnInput → the
 * provider's own converters, with a digest that differs every round and a
 * nudge written mid-loop.
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

vi.mock("./situational-awareness.js", () => ({
  buildSituationalAwareness: async (_op: unknown, turnIdx: number) => `[SITUATIONAL CONTEXT] round ${turnIdx}`,
}));

import type { Op } from "../../ops/types.js";
import type { TurnInput } from "../adapter-contract.js";
import { appendOpMessage } from "../store.js";
import { DIGEST_EVERY, writeDigestRow } from "./digest-row.js";
import { buildTurnInput } from "./build-input.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { replayableReasoning, type ReasoningProvider } from "../adapters/row-reasoning.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";

const MODEL = "m";
const ROUNDS = 2 * DIGEST_EVERY + 2;
const NUDGE_AT = 3;
/** A round that has both a nudge and a digest: the two rows are sent as one. */
const NUDGE_WITH_DIGEST_AT = DIGEST_EVERY;

/** The transport rows, each replayed payload on the row it belongs to. */
const withReasoning = (provider: ReasoningProvider) => (input: TurnInput) =>
  canonicalToTransport(input.messages, input.pendingRedirect, undefined, undefined, replayableReasoning(input.messages, provider, MODEL));
const codexItems = (input: TurnInput) => convertMessagesToInput(
  withReasoning("codex")(input).map((m) => ({ role: m.role, content: m.content, tool_call_id: m.toolCallId } as ChatCompletionMessageParam)),
) as unknown[];
const openaiCompat = (input: TurnInput) => canonicalToChatParam(input.messages, input.pendingRedirect);

/** Grok 5 and later: encrypted reasoning goes back, over the Responses API. */
const grok5Items = (input: TurnInput) => convertMessagesToInput(
  canonicalToChatParam(input.messages, input.pendingRedirect, undefined, undefined, undefined, replayableReasoning(input.messages, "xai", MODEL)),
) as unknown[];

const WIRES: Record<ProviderId, Array<(input: TurnInput) => unknown[]>> = {
  anthropic: [withReasoning("anthropic")],
  "anthropic-api": [withReasoning("anthropic")],
  codex: [withReasoning("codex"), codexItems],
  gemini: [withReasoning("gemini"), (input) => toGeminiContents(withReasoning("gemini")(input))],
  xai: [openaiCompat, grok5Items], openai: [openaiCompat], local: [openaiCompat],
  "ollama-cloud": [openaiCompat], custom: [openaiCompat],
};
const REASONING_OF: Partial<Record<ProviderId, ReasoningProvider>> = { anthropic: "anthropic", "anthropic-api": "anthropic", codex: "codex", gemini: "gemini", xai: "xai" };

let seq = 0;
async function rounds(provider: ProviderId): Promise<TurnInput[]> {
  const op = {
    id: `op_append_only_${Date.now()}_${seq++}`, type: "chat_turn", task: "x", lane: "interactive",
    contextPack: { routing: { preferredProvider: provider } },
  } as unknown as Op;
  const row = (turnIdx: number, seqInTurn: number, role: "user" | "assistant" | "tool_result", content: unknown) =>
    appendOpMessage({ messageId: `${role}-${op.id}-${turnIdx}-${seqInTurn}`, opId: op.id, turnIdx, seqInTurn, role, content, createdAt: new Date().toISOString() });
  row(0, 0, "user", { text: "build it" });
  const inputs: TurnInput[] = [];
  for (let turn = 0; turn < ROUNDS; turn++) {
    if (turn === NUDGE_AT || turn === NUDGE_WITH_DIGEST_AT) row(turn, 0, "user", { text: `nudge ${turn}`, kind: "nudge" });
    await writeDigestRow(op, turn);
    inputs.push(await buildTurnInput(op, turn, null));
    const reasoning = REASONING_OF[provider];
    row(turn, 10, "assistant", {
      text: "", toolCalls: [{ id: `c${turn}`, name: "bash", arguments: "{}" }],
      ...(reasoning ? { reasoningPayload: { provider: reasoning, model: MODEL, data: [`thought ${turn}`] } } : {}),
    });
    row(turn, 11, "tool_result", { toolCallId: `c${turn}`, result: `out ${turn}`, status: "ok" });
  }
  return inputs;
}

describe("a tool loop's requests only ever grow at the end", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: each step's request starts with the step before it", async (provider) => {
    const inputs = await rounds(provider);
    expect(JSON.stringify(inputs.at(-1)!.messages)).toContain(`round ${2 * DIGEST_EVERY}`);
    for (const wire of WIRES[provider]) {
      const requests = inputs.map((i) => wire(i));
      for (let r = 1; r < requests.length; r++) {
        expect(requests[r].length, `step ${r}`).toBeGreaterThan(requests[r - 1].length);
        expect(requests[r].slice(0, requests[r - 1].length), `step ${r}`).toEqual(requests[r - 1]);
      }
    }
  });

  it.each(Object.entries(REASONING_OF) as Array<[ProviderId, ReasoningProvider]>)("%s: every earlier step's reasoning goes back, across nudges and digests", async (provider, reasoning) => {
    const inputs = await rounds(provider);
    inputs.forEach((input, turn) => {
      expect([...replayableReasoning(input.messages, reasoning, MODEL).values()].flat(), `step ${turn}`)
        .toEqual(Array.from({ length: turn }, (_, i) => `thought ${i}`));
    });
  });
});
