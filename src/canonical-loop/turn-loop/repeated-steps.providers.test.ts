/**
 * What each provider is really sent once a model has looped. Drives the real
 * seam: the guard's count, the commit's mark, op_messages, buildTurnInput and
 * the provider's own converters. Every provider is listed: a new one fails
 * until it is.
 */
import { describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Op } from "../../ops/types.js";
import { convertMessages } from "../../anthropic-client/request.js";
import { convertMessagesToInput } from "../../codex-message-convert.js";
import { PROVIDER_IDS, type ProviderId } from "../../providers/provider-ids.js";
import { toOllamaMessages } from "../../providers/adapters/ollama-native-request.js";
import type { TurnInput } from "../adapter-contract.js";
import { canonicalToTransport } from "../adapters/canonical-to-transport.js";
import { toGeminiContents } from "../adapters/gemini-native-transport.js";
import { canonicalToChatParam } from "../adapters/openai-compat/canonical-to-chat-param.js";
import { replayableReasoning, type ReasoningProvider } from "../adapters/row-reasoning.js";
import { makeCanonicalLoopContext } from "../middlewares/ctx.test-helper.js";
import { repeatOutputMiddleware, repeatsThisTurn } from "../middlewares/repeat-output.js";
import { appendOpMessage, readOpMessages } from "../store.js";
import { buildTurnInput } from "./build-input.js";
import { markRepeats } from "./repeated-steps.js";

const MODEL = "m";
const CLAIM = "The overlay is the smoking gun: every particle is alive and no sprite is drawn.";
const transport = (provider?: ReasoningProvider) => (input: TurnInput) =>
  canonicalToTransport(input.messages, undefined, undefined, undefined, provider && replayableReasoning(input.messages, provider, MODEL)).map((m) => ({
    role: m.role, content: m.content,
    ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
    ...(m.toolCalls ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: t.arguments } })) } : {}),
    ...(m.reasoningPayload ? { _thinking: m.reasoningPayload } : {}),
  }) as unknown as ChatCompletionMessageParam);
type Wire = (input: TurnInput) => unknown;
const claude: Wire = (input) => convertMessages(transport("anthropic")(input));
const chat: Wire = (input) => canonicalToChatParam(input.messages, undefined);
const ollama: Wire = (input) => toOllamaMessages("", canonicalToChatParam(input.messages, undefined));

const WIRES: Record<ProviderId, Wire[]> = {
  anthropic: [claude], "anthropic-api": [claude],
  codex: [(input) => convertMessagesToInput(transport("codex")(input))],
  gemini: [(input) => toGeminiContents(canonicalToTransport(input.messages, undefined))],
  openai: [chat], xai: [chat], custom: [chat], local: [chat, ollama], "ollama-cloud": [chat, ollama],
};

let seq = 0;
/** A model that says CLAIM and makes the same call on every one of `turns`. */
async function looped(provider: ProviderId, turns: number): Promise<{ op: Op; inputs: TurnInput[] }> {
  const op = { id: `op_loop_${Date.now()}_${seq++}`, type: "chat_turn", task: "x", lane: "interactive", contextPack: { routing: { preferredProvider: provider } } } as unknown as Op;
  const add = (turnIdx: number, seqInTurn: number, role: "user" | "assistant" | "tool_result", content: unknown) =>
    appendOpMessage({ messageId: `${role}-${op.id}-${turnIdx}-${seqInTurn}`, opId: op.id, turnIdx, seqInTurn, role, content, createdAt: "" });
  add(0, 0, "user", { text: "fix the rain" });
  const inputs: TurnInput[] = [];
  for (let turnIdx = 0; turnIdx < turns; turnIdx++) {
    const verdict = await repeatOutputMiddleware.afterModelCall!(makeCanonicalLoopContext({
      op, turnIdx, assistantContent: CLAIM, toolCalls: [{ toolCallId: `c${turnIdx}`, tool: "bash", args: {} }],
    }));
    const [reply] = markRepeats([{ role: "assistant", content: { text: CLAIM, toolCalls: [{ id: `c${turnIdx}`, name: "bash", arguments: "{}" }] } }], repeatsThisTurn(op.id, turnIdx));
    add(turnIdx, 10, "assistant", reply.content);
    add(turnIdx, 11, "tool_result", { toolCallId: `c${turnIdx}`, result: "same dump" });
    if (verdict?.kind === "nudge") add(turnIdx + 1, 0, "user", { text: verdict.message, kind: "nudge" });
    inputs.push(await buildTurnInput(op, turnIdx + 1, null));
  }
  return { op, inputs };
}
const count = (sent: unknown, what: string) => JSON.stringify(sent).split(what).length - 1;

describe("a looping model is not shown its own loop", () => {
  it("covers every provider", () => {
    expect(Object.keys(WIRES).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS)("%s: the reply and its result are sent once, with the note to check the claim", async (provider) => {
    const { op, inputs } = await looped(provider, 4);
    for (const wire of WIRES[provider]) {
      expect(count(wire(inputs[1]), "smoking gun"), "one repeat is not a loop").toBe(2);
      for (const input of inputs.slice(2)) {
        expect(count(wire(input), "smoking gun")).toBe(1);
        expect(count(wire(input), "same dump")).toBe(1);
        expect(count(wire(input), "open what the claim rests on")).toBeGreaterThan(0);
      }
      expect(JSON.stringify(wire(inputs[3]))).not.toBe(JSON.stringify(wire(inputs[2])));
    }
    expect(count(readOpMessages(op.id), "smoking gun"), "the stored chat keeps every copy").toBe(4);
  });
});
