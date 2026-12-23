// Per-event parser for the Codex Responses API SSE stream. Each `data: ...`
// JSON line decodes into a CodexStreamEvent; processCodexEvent translates
// one event into zero or more output yields and mutates the per-stream
// state object. The orchestrator owns the line buffer + silence timer +
// abort wiring; this module owns the event-shape decoding.

import { parseReasoningItem, type ReasoningItem } from "../codex-message-convert.js";
import { encodeToolCallId } from "../codex-message-convert.js";
import { createLogger } from "../logger.js";
import { CitationState } from "./citations.js";
import { ReplyParts } from "../providers/reply-parts.js";
import type {
  CodexStreamEvent,
  CodexStreamYield,
  CodexToolCallAccum,
} from "./types.js";

const logger = createLogger("codex-client.stream");

export interface CodexStreamState {
  fullText: string;
  // Tool calls keyed by item_id (used in streaming events as the lookup key).
  // Each entry stores the compound id (call_id|item_id), name, and arguments.
  toolCalls: Map<string, CodexToolCallAccum>;
  // Compound ids of tool calls already yielded live (via a *.done or
  // response.completed event). flushOnAbnormalClose must NOT re-yield these —
  // a live call left in `toolCalls` would otherwise be dispatched a second
  // time if the stream drops before response.completed (e.g. email sent twice).
  consumedToolCallIds: Set<string>;
  usage: { inputTokens: number; outputTokens: number; cachedTokens?: number };
  responseId: string | undefined;
  // Why the response ended, from its terminal event (see stopReasonOf);
  // undefined until one arrives.
  stopReason: string | undefined;
  reasoningItems: ReasoningItem[];
  // Summary keys (item_id:summary_index) that already streamed live deltas, so
  // the terminal `.done` event doesn't re-emit the same text. The ChatGPT Codex
  // backend sends only `.done` (no deltas) — those keys are never added, so the
  // full text emits once from `.done`; a true-streaming Responses API adds the
  // key on the first delta and the `.done` is suppressed.
  reasoningSummaryStreamed: Set<string>;
  // OpenAI's source markers, swapped for links on the way out (citations.ts).
  // `fullText` keeps the text as it arrived.
  citations: CitationState;
  // Each message item is a part of the reply; `messageId` is the one being read.
  parts: ReplyParts;
  messageId: string;
}

export function createCodexStreamState(): CodexStreamState {
  return {
    fullText: "",
    toolCalls: new Map(),
    consumedToolCallIds: new Set(),
    usage: { inputTokens: 0, outputTokens: 0 },
    responseId: undefined,
    stopReason: undefined,
    reasoningItems: [],
    reasoningSummaryStreamed: new Set(),
    citations: new CitationState(),
    parts: new ReplyParts(),
    messageId: "",
  };
}

export async function* processCodexEvent(
  event: CodexStreamEvent,
  state: CodexStreamState,
  model: string,
): AsyncGenerator<CodexStreamYield> {
  if (yield* outputText(event, state)) return;

  // Reasoning-summary output (requested via `reasoning: { summary: "auto" }`),
  // surfaced so the UI renders a "Thinking" block. Two delivery shapes:
  //   • True-streaming Responses API: incremental `.delta` events, then `.done`.
  //   • ChatGPT Codex backend (chatgpt.com/backend-api/codex): no deltas — the
  //     whole summary arrives once in `.done` (`.text`).
  // Emit deltas live; on `.done` emit the full text only if no delta streamed
  // for that summary (keyed by item_id:summary_index), so the two shapes never
  // double up. A new summary part gets a blank-line separator.
  if (event.type === "response.reasoning_summary_text.delta" && event.delta) {
    state.reasoningSummaryStreamed.add(`${event.item_id ?? ""}:${event.summary_index ?? 0}`);
    yield { type: "reasoning_summary", delta: event.delta };
    return;
  }
  if (event.type === "response.reasoning_summary_text.done") {
    const key = `${event.item_id ?? ""}:${event.summary_index ?? 0}`;
    if (!state.reasoningSummaryStreamed.has(key) && typeof event.text === "string" && event.text.length > 0) {
      yield { type: "reasoning_summary", delta: event.text };
    }
    return;
  }
  if (event.type === "response.reasoning_summary_part.added") {
    yield { type: "reasoning_summary", delta: "\n\n" };
    return;
  }

  // Capture tool name + IDs from output_item.added events.
  // This fires BEFORE function_call_arguments deltas and carries:
  //   item.id    = "fc_..." (the output item ID, used as item_id in deltas)
  //   item.call_id = "call_..." (the call ID used for function_call_output)
  if (event.type === "response.output_item.added") {
    const rawItem = event as unknown as Record<string, unknown>;
    const item = rawItem.item as Record<string, unknown> | undefined;
    if (item?.type === "function_call") {
      const itemId = (item.id as string) || "";
      const callId = (item.call_id as string) || "";
      const lookupKey = itemId || callId;
      if (lookupKey) {
        const existing = state.toolCalls.get(lookupKey) || {
          id: encodeToolCallId(callId, itemId),
          callId,
          itemId,
          name: "",
          arguments: "",
        };
        if (item.name) existing.name = item.name as string;
        if (callId) existing.callId = callId;
        if (itemId) existing.itemId = itemId;
        existing.id = encodeToolCallId(existing.callId, existing.itemId);
        state.toolCalls.set(lookupKey, existing);
      }
    }
    return;
  }

  // The client-run tool_search (client-tool-search.ts) arrives whole in its
  // output_item.done: no argument deltas. LAX runs it as its tool_search tool.
  // OpenAI's own web search (web_search_call) has already run when it is done.
  // A reasoning item is kept here too: on LAX's real requests the ChatGPT
  // backend ends with `response.completed` carrying `output: []` (measured
  // 2026-12-19 on gpt-6.3-astra and gpt-6.2-sol), so the item's own done
  // event is the only place its encrypted_content arrives.
  if (event.type === "response.output_item.done") {
    const item = (event as unknown as Record<string, unknown>).item as Record<string, unknown> | undefined;
    if (item?.type === "reasoning") yield* keepReasoningItem(item, state);
    if (item?.type === "tool_search_call") yield* yieldToolSearchCall(item, state);
    if (item?.type === "web_search_call") yield { type: "provider_search", arguments: JSON.stringify(item.action ?? {}) };
    return;
  }

  // Function call arguments delta — item_id is the lookup key (matches
  // the item.id from output_item.added). Some events use call_id instead.
  if (event.type === "response.function_call_arguments.delta") {
    const rawDelta = event as unknown as Record<string, unknown>;
    const lookupKey = (rawDelta.item_id as string) || event.call_id || "";
    if (lookupKey) {
      const existing = state.toolCalls.get(lookupKey) || {
        id: lookupKey,
        callId: event.call_id || lookupKey,
        itemId: (rawDelta.item_id as string) || "",
        name: event.name || "",
        arguments: "",
      };
      if (event.name) existing.name = event.name;
      existing.arguments += event.delta || "";
      state.toolCalls.set(lookupKey, existing);
      yield { type: "tool_input", name: existing.name };
    }
    return;
  }

  // Function call done — yield the complete tool call with compound ID
  if (event.type === "response.function_call_arguments.done") {
    const rawEvent = event as unknown as Record<string, unknown>;
    const lookupKey = (rawEvent.item_id as string) || event.call_id || "";
    const tc = lookupKey ? state.toolCalls.get(lookupKey) : undefined;
    if (tc && tc.name) {
      state.consumedToolCallIds.add(tc.id);
      yield { type: "tool_call", id: tc.id, name: tc.name, arguments: state.citations.inArguments(tc.itemId, tc.arguments) };
    } else if (lookupKey) {
      const name = tc?.name || (rawEvent.name as string) || "";
      const args = (rawEvent.arguments as string) || tc?.arguments || "";
      const callId = event.call_id || (rawEvent.call_id as string) || lookupKey;
      const itemId = (rawEvent.item_id as string) || "";
      if (name || args) {
        const compoundId = encodeToolCallId(callId, itemId);
        state.consumedToolCallIds.add(compoundId);
        yield { type: "tool_call", id: compoundId, name, arguments: state.citations.inArguments(itemId, args) };
      }
    }
    return;
  }

  // (Removed: image_generation_call handler. Codex OAuth endpoint
  // doesn't actually return image data in the stream — see the note
  // in request.ts around the tools block explaining why the request
  // shape doesn't work for this endpoint. User generates images via
  // browser-driven navigation to a paid LLM site instead.)

  // Response ended. `response.incomplete` is how the API ends a reply cut
  // off at the output limit; it carries the same response body.
  if (event.type === "response.completed" || event.type === "response.done" || event.type === "response.incomplete") {
    yield* finalizeCompleted(event, state, model);
  }
}

/** The response's status, or for an incomplete one the reason it stopped. */
function stopReasonOf(event: CodexStreamEvent): string {
  const status = event.response?.status ?? (event.type === "response.incomplete" ? "incomplete" : "completed");
  return status === "incomplete" ? event.response?.incomplete_details?.reason ?? status : status;
}

async function* finalizeCompleted(
  event: CodexStreamEvent,
  state: CodexStreamState,
  model: string,
): AsyncGenerator<CodexStreamYield> {
  state.stopReason = stopReasonOf(event);
  yield* shownText(state, state.citations.end());
  // Capture the response ID for previous_response_id on the next turn
  if (event.response?.id) {
    state.responseId = event.response.id;
  }

  if (event.response?.usage) {
    state.usage.inputTokens = event.response.usage.input_tokens || 0;
    state.usage.outputTokens = event.response.usage.output_tokens || 0;
    // Part of input_tokens, as on every OpenAI-shaped API. Dropped here, Codex
    // read as never caching anywhere LAX reports usage (2026-12-01).
    const cached = event.response.usage.input_tokens_details?.cached_tokens;
    if (typeof cached === "number") state.usage.cachedTokens = cached;
  }
  // Extract tool calls, text, AND reasoning from the completed response.
  // Some Codex responses arrive as a single completed event without streaming
  // output_text.delta events first — we still need to surface that text.
  if (event.response?.output) {
    for (const item of event.response.output) {
      // Capture reasoning items for replay on the next turn.
      // These contain encrypted_content and summary that must be
      // sent back verbatim — the API rejects requests without them.
      if (item.type === "reasoning") {
        yield* keepReasoningItem(item as unknown as Record<string, unknown>, state);
        continue;
      }

      if (item.type === "tool_search_call") {
        yield* yieldToolSearchCall(item as unknown as Record<string, unknown>, state);
        continue;
      }

      if (item.type === "function_call" && item.call_id) {
        // Use the item's own id (fc_...) as lookup key to avoid duplicates
        const lookupKey = (item as unknown as Record<string, unknown>).id as string || item.call_id;
        if (!state.toolCalls.has(lookupKey)) {
          const itemId = (item as unknown as Record<string, unknown>).id as string || "";
          const compoundId = encodeToolCallId(item.call_id, itemId);
          state.toolCalls.set(lookupKey, {
            id: compoundId,
            callId: item.call_id,
            itemId,
            name: item.name || "",
            arguments: item.arguments || "",
          });
          state.consumedToolCallIds.add(compoundId);
          yield {
            type: "tool_call",
            id: compoundId,
            name: item.name || "",
            arguments: state.citations.inArguments(itemId, item.arguments || ""),
          };
        }
      }
      // Recover text from message items if we never saw streaming deltas
      if (item.type === "message" && Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === "output_text" && typeof part.text === "string" && part.text.length > state.fullText.length) {
            const missing = part.text.slice(state.fullText.length);
            if (missing) {
              state.fullText += missing;
              const itemId = item.id ?? "";
              for (const annotation of part.annotations ?? []) state.citations.add(itemId, annotation);
              yield* messageText(state, itemId, missing);
              yield* shownText(state, state.citations.end());
            }
          }
        }
      }
    }
  }

  // Classify the response so upstream knows why it ended the way it did
  const outputSnapshot = event.response?.output ?? null;
  const outputTypesArr = Array.isArray(outputSnapshot) ? outputSnapshot.map((o) => o?.type || "?") : [];
  const { classifyCodexResponse, logClassification } = await import("../response-classifier.js");
  const classification = classifyCodexResponse({
    hasText: !!state.fullText.trim(),
    hasToolCalls: state.toolCalls.size > 0,
    outputTypes: outputTypesArr,
    status: event.response?.status,
    inputTokens: state.usage.inputTokens,
    outputTokens: state.usage.outputTokens,
    responseText: state.fullText,
  });
  logClassification("codex", model, classification);
  // Attach classification to the done event so the agent loop can use it
  (state.usage as Record<string, unknown>).classification = classification;
}

/**
 * Stream ended without response.completed — flush any tool calls that were
 * collected but never finalized, and classify the (incomplete) response.
 * Codex sometimes closes the stream after delta events but before
 * function_call_arguments.done — we'd lose the tool call otherwise.
 */
export async function* flushOnAbnormalClose(
  state: CodexStreamState,
  model: string,
): AsyncGenerator<CodexStreamYield> {
  logger.warn(`[codex] Stream ended without response.completed event. hasText=${!!state.fullText.trim()} toolCalls=${state.toolCalls.size} usage=${state.usage.inputTokens}in/${state.usage.outputTokens}out`);

  yield* shownText(state, state.citations.end());

  // Flush collected tool calls that were never yielded (happens on abnormal stream close)
  // Only yield if the arguments are valid JSON — partial args from truncated streams
  // produce broken tool calls with undefined fields.
  for (const tc of state.toolCalls.values()) {
    if (!tc.name) continue;
    // Skip calls already yielded live — re-yielding would dispatch them a
    // second time (e.g. an email_send that completed before the stream dropped).
    if (state.consumedToolCallIds.has(tc.id)) {
      logger.warn(`[codex] Not re-flushing already-dispatched tool call on abnormal close: ${tc.name} (${tc.id})`);
      continue;
    }
    let argsOk = false;
    try { JSON.parse(tc.arguments); argsOk = true; } catch { /* partial JSON */ }
    if (argsOk) {
      logger.warn(`[codex] Flushing unyielded tool call: ${tc.name}(${tc.arguments.slice(0, 100)})`);
      yield { type: "tool_call", id: tc.id, name: tc.name, arguments: state.citations.inArguments(tc.itemId, tc.arguments) };
    } else {
      logger.error(`[codex] Dropping truncated tool call: ${tc.name}(${tc.arguments.length} bytes of partial JSON). Codex stream closed mid-response — likely hit reasoning budget. Consider reducing prompt complexity or increasing max_tokens.`);
    }
  }

  const { classifyCodexResponse, logClassification } = await import("../response-classifier.js");
  const classification = classifyCodexResponse({
    hasText: !!state.fullText.trim(),
    hasToolCalls: state.toolCalls.size > 0,
    outputTypes: [],
    inputTokens: state.usage.inputTokens,
    outputTokens: state.usage.outputTokens,
    responseText: state.fullText,
  });
  logClassification("codex", model, classification);
  (state.usage as Record<string, unknown>).classification = classification;
}

/** The events that carry the reply's text and its sources. True when this was one. */
function* outputText(event: CodexStreamEvent, state: CodexStreamState): Generator<CodexStreamYield, boolean> {
  if (event.type === "response.output_text.delta" && event.delta) {
    state.fullText += event.delta;
    yield* messageText(state, event.item_id ?? "", event.delta);
    return true;
  }
  if (event.type === "response.output_text.annotation.added") {
    state.citations.add(event.item_id ?? "", event.annotation);
    return true;
  }
  if (event.type === "response.output_text.done") {
    yield* shownText(state, state.citations.end());
    return true;
  }
  return false;
}

/** A piece of a message item's text. A new item is a new part of the reply. */
function* messageText(state: CodexStreamState, itemId: string, delta: string): Generator<CodexStreamYield> {
  if (itemId !== state.messageId) {
    yield* shownText(state, state.citations.end());
    state.messageId = itemId;
    state.parts.begin();
  }
  yield* shownText(state, state.citations.text(itemId, delta));
}

function* shownText(state: CodexStreamState, text: string): Generator<CodexStreamYield> {
  const delta = state.parts.show(text);
  if (delta) yield { type: "text", delta };
}

/** A reasoning item, once: from its own output_item.done or from the
 *  completed response, whichever carries it first (a stream may carry both). */
function* keepReasoningItem(item: Record<string, unknown>, state: CodexStreamState): Generator<CodexStreamYield> {
  const parsed = parseReasoningItem(item);
  if (!parsed) return;
  const same = (a: ReasoningItem) => (parsed.id ? a.id === parsed.id : a.encrypted_content === parsed.encrypted_content);
  if (state.reasoningItems.some(same)) return;
  state.reasoningItems.push(parsed);
  yield { type: "reasoning", item: parsed };
}

/** A client-run tool_search call, once: as LAX's tool_search tool call, its
 *  arguments as JSON. Keyed like a function call so response.completed does not
 *  yield it again. */
function* yieldToolSearchCall(item: Record<string, unknown>, state: CodexStreamState): Generator<CodexStreamYield> {
  const callId = typeof item.call_id === "string" ? item.call_id : "";
  const itemId = typeof item.id === "string" ? item.id : "";
  const lookupKey = itemId || callId;
  if (!lookupKey || state.toolCalls.has(lookupKey)) return;
  const id = encodeToolCallId(callId || itemId, itemId || undefined);
  const args = JSON.stringify(item.arguments ?? {});
  state.toolCalls.set(lookupKey, { id, callId: callId || itemId, itemId, name: "tool_search", arguments: args });
  state.consumedToolCallIds.add(id);
  yield { type: "tool_call", id, name: "tool_search", arguments: args };
}
