// Canonical messages → OpenAI ChatCompletionMessageParam[]. The rows, their
// order and their text are canonicalToTransport's, the same as every other
// provider's; this spells each one the way the OpenAI client expects
// (`tool_calls`/`tool_call_id`, images as multi-part content) and adds the two
// things only a local runtime's template asks for (assistantRowShape,
// replayReasoning) and the encrypted reasoning Grok 5 is sent back
// (encryptedReasoning).

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { CanonicalMessage } from "../../contract-types.js";
import type { TurnInput } from "../../adapter-contract.js";
import type { TransportMessage } from "../anthropic/types.js";
import { canonicalToTransport } from "../canonical-to-transport.js";
import { imagesToOpenAIParts } from "../images-to-openai-parts.js";

export function canonicalToChatParam(
  messages: CanonicalMessage[],
  pendingRedirect: TurnInput["pendingRedirect"],
  validToolNames?: ReadonlySet<string>,
  // A runtime whose template renders an assistant row's text OR its tool
  // calls (never both) gets the calls: the preamble text is left out of the
  // wire row. Declared per model (model-profile assistantRowShape).
  assistantRowShape: "text-and-tool-calls" | "text-or-tool-calls" = "text-and-tool-calls",
  // Send each assistant row's own reasoning back on the rows of the current
  // tool loop — those after the last user row, which is where the Qwen
  // templates render a prior `<think>`. A preamble dropped from the content
  // by text-or-tool-calls rides along there too, so the model keeps its plan.
  replayReasoning = false,
  // Encrypted reasoning items by assistant messageId (row-reasoning.ts). They go
  // on the row as `_reasoning`, which codex-message-convert.ts turns into the
  // Responses API's own items; only a request sent there may carry them.
  encryptedReasoning?: ReadonlyMap<string, unknown>,
): ChatCompletionMessageParam[] {
  const lastUserIdx = messages.reduce((last, m, i) => (m.role === "user" ? i : last), -1);
  // One entry per assistant row, in order: canonicalToTransport sends exactly
  // one row for each.
  const ownReasoning = messages.flatMap((m, i) => {
    if (m.role !== "assistant") return [];
    const own = (m.content as { reasoning?: unknown } | null | undefined)?.reasoning;
    return [replayReasoning && i > lastUserIdx ? (typeof own === "string" ? own : "") : null];
  });
  let assistantsSeen = 0;
  return canonicalToTransport(messages, pendingRedirect, validToolNames, undefined, encryptedReasoning).map((m): ChatCompletionMessageParam => {
    if (m.role === "assistant") return assistantParam(m, assistantRowShape, ownReasoning[assistantsSeen++]);
    if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId ?? "tc-unknown", content: m.content };
    if (m.role === "user" && m.images) return { role: "user", content: imagesToOpenAIParts(m.content, m.images) };
    return { role: m.role, content: m.content };
  });
}

/** `ownReasoning` is null on a row that sends none back. */
function assistantParam(
  m: TransportMessage,
  shape: "text-and-tool-calls" | "text-or-tool-calls",
  ownReasoning: string | null,
): ChatCompletionMessageParam {
  const dropText = shape === "text-or-tool-calls" && m.toolCalls !== undefined;
  const reasoning = ownReasoning === null
    ? ""
    : [ownReasoning, dropText ? m.content : ""].filter((s) => s.trim().length > 0).join("\n\n");
  return {
    role: "assistant",
    content: dropText ? "" : m.content,
    ...(m.toolCalls ? {
      tool_calls: m.toolCalls.map((t) => ({
        id: t.id,
        type: "function" as const,
        function: { name: t.name, arguments: t.arguments },
      })),
    } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(Array.isArray(m.reasoningPayload) ? { _reasoning: m.reasoningPayload } : {}),
  };
}
