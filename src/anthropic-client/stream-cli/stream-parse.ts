// JSON-line parser for the `claude` CLI's --output-format stream-json stream.
// One stream-cli generator → one CliStreamState; the orchestrator splits
// the subprocess stdout into lines and feeds each to processStreamLine,
// yielding events. State stays in the orchestrator's scope so the parser
// is pure(ish) per call — text dedup, suppression, and the
// emittedNativeTools/firstResponseSeen flags live on the state object.

import { cleanUrls, filterStreamDelta, stripToolCallBlocks } from "../parse.js";
import { extractToolCallsFromText } from "../../canonical-loop/public/tool-call-text.js";
import { newToolCallId } from "../request.js";
import { NATIVE_CLI_TOOL_SET } from "./cli-args.js";
import type { StreamEvent } from "../types.js";
import { ReplyParts } from "../../providers/reply-parts.js";
import { createLogger } from "../../logger.js";
import { redactCredentials } from "../../security/secrets/index.js";

const logger = createLogger("anthropic-client.stream-cli.parse");

export interface CliStreamState {
  fullText: string;
  prevText: string;
  suppressing: boolean;
  /** Each message of the run (one after every tool the CLI runs) is a part of the reply. */
  parts: ReplyParts;
  usage: Record<string, number>;
  /** Set true when a native tool_use block is emitted in an assistant event.
   *  Read in the result event to skip text-based tool_call parsing — without
   *  this we double-emit when Opus uses native tool_use AND its textual
   *  representation matches the text-call regex. */
  emittedNativeTools: boolean;
  /** Flipped on the first text byte from the model. Orchestrator polls
   *  this after each line to stop the progress timer. */
  firstResponseSeen: boolean;
  /** The API stop_reason for this turn (end_turn / tool_use / max_tokens …).
   *  The CLI carries it in the `message_delta` stream_event AND the top-level
   *  `result` frame; we capture whichever we see and fold it into the `done`
   *  event so the adapter can derive a signal-driven terminalReason instead of
   *  inferring done-ness from tool shape. */
  stopReason?: string;
}

export function createCliStreamState(): CliStreamState {
  return {
    fullText: "",
    prevText: "",
    suppressing: false,
    parts: new ReplyParts(),
    usage: {},
    emittedNativeTools: false,
    firstResponseSeen: false,
    stopReason: undefined,
  };
}

/**
 * Parse one JSON line from the CLI stdout and yield any StreamEvents it
 * produces. Mutates state in place. Caller is responsible for stopping
 * iteration when a `done` event is yielded (the orchestrator's outer loop
 * needs to clean up subprocess + MCP config files in finally).
 */
export function* processStreamLine(
  line: string,
  state: CliStreamState,
  validToolNames: Set<string>,
): Generator<StreamEvent> {
  if (!line.trim()) return;
  let event: unknown;
  try { event = JSON.parse(line); } catch { return; }
  const ev = event as Record<string, unknown>;

  // With --include-partial-messages, Claude Code wraps API stream frames
  // in { type: "stream_event", event: { ... } }. Extract text_deltas so
  // they flow to the UI token-by-token instead of waiting for the full
  // content block to land.
  if (ev.type === "stream_event" && ev.event) {
    const inner = ev.event as Record<string, unknown>;
    const delta = inner.delta as Record<string, unknown> | undefined;
    if (inner.type === "message_start") state.parts.begin();
    // The `message_delta` frame carries the turn's stop_reason (end_turn /
    // tool_use / max_tokens). Capture it — it arrives just before the final
    // `result` frame and is the streaming-authoritative source.
    if (inner.type === "message_delta" && typeof delta?.stop_reason === "string") {
      state.stopReason = delta.stop_reason;
    }
    // Extended-thinking summary deltas from the `claude` CLI's stream-json —
    // reasoning, surfaced on the thinking lane. signature/redacted blocks carry
    // no readable text and are skipped. A model's progress updates stay on
    // this lane too: the CLI builds its own request, so this side cannot ask
    // for `display: "updates"` (thinking-display.ts) or learn which display
    // the CLI chose, and without that nothing tells an update from reasoning.
    if (inner.type === "content_block_delta" && delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
      yield { type: "thinking", delta: delta.thinking };
      return;
    }
    // A piece of a tool call's arguments: the call is still being written.
    if (inner.type === "content_block_delta" && delta?.type === "input_json_delta") {
      yield { type: "tool_input", name: "" };
      return;
    }
    if (inner.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
      state.firstResponseSeen = true;
      // Track prevText so the later full-block assistant event doesn't
      // re-yield the same text we already emitted as deltas.
      state.prevText += delta.text;
      state.fullText += delta.text;
      const cleanDelta = filterStreamDelta(delta.text, state.suppressing);
      if (cleanDelta.suppress) { state.suppressing = true; }
      else if (cleanDelta.text) { state.suppressing = false; yield { type: "text", delta: state.parts.show(cleanUrls(cleanDelta.text)) }; }
    }
    return;
  }

  if (ev.type === "assistant") {
    const message = ev.message as { content?: unknown } | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) return;

    const fullBlockText = content
      .filter((b: { type?: string; text?: string }) => b.type === "text" && typeof b.text === "string")
      .map((b: { text: string }) => b.text)
      .join("");
    if (fullBlockText.length > state.prevText.length) {
      const delta = fullBlockText.slice(state.prevText.length);
      state.prevText = fullBlockText;
      state.fullText = fullBlockText;
      process.stdout.write(`[claude] ${delta.replace(/\n/g, "\\n").slice(0, 200)}\n`);
      state.firstResponseSeen = true;
      const cleanDelta = filterStreamDelta(delta, state.suppressing);
      if (cleanDelta.suppress) { state.suppressing = true; }
      else if (cleanDelta.text) { state.suppressing = false; yield { type: "text", delta: state.parts.show(cleanUrls(cleanDelta.text)) }; }
    }
    // Also capture NATIVE tool_use blocks. Opus 4.7 sometimes emits these
    // alongside or instead of the text-JSON protocol the CLI prompt primes
    // it with. Without this pass, native tool calls were silently dropped
    // and the loop ended the turn with no tool call.
    //
    // Skip `mcp__*` blocks — those are routed end-to-end through the MCP
    // bridge (which executes them via /api/mcp/call). If we ALSO yielded
    // them here, the agent loop would try to re-run them with the prefixed
    // name, fail the tool-map lookup, hit default-deny in the policy, and
    // feed a spurious BLOCKED result back into the model's context.
    for (const b of content as Array<Record<string, unknown>>) {
      if (b?.type === "tool_use" && b.name) {
        const name = String(b.name);
        if (NATIVE_CLI_TOOL_SET.has(name)) {
          // Native Claude tool (e.g. WebSearch): the CLI subprocess runs it and
          // folds the tool_result into its final text. It is NOT a LAX tool, so
          // yielding a tool_call would make the outer loop re-dispatch a tool it
          // doesn't own → tool-map miss → default-deny → spurious BLOCKED in the
          // model's context. Surface as activity (UI card + no-tool-fallback
          // guard) and let the subprocess's text carry the answer.
          logger.info(`[claude] native CLI tool (subprocess-handled): ${name}`);
          const nativeArgs = typeof b.input === "object" && b.input ? b.input : {};
          yield { type: "mcp_activity", name, arguments: JSON.stringify(nativeArgs) };
          continue;
        }
        if (name.startsWith("mcp__")) {
          logger.info(`[claude] MCP tool_use (handled via bridge): ${name}`);
          // Signal to the agent loop that tool activity happened, so its
          // "toolCalls.length === 0 → auto-route to build_app" fallback
          // doesn't misfire. The tool already ran via MCP. Include args
          // so run-anthropic can forward as a real tool_start event
          // (sidebar live-progress used to be dark for Anthropic workers
          // because mcp_activity carried just the name and never reached
          // the worker's event stream).
          const mcpArgs = typeof b.input === "object" && b.input ? b.input : {};
          yield { type: "mcp_activity", name, arguments: JSON.stringify(mcpArgs) };
          continue;
        }
        const args = typeof b.input === "object" && b.input ? b.input : {};
        logger.info(`[claude] Native tool_use: ${name}(${JSON.stringify(args).slice(0, 80)})`);
        state.emittedNativeTools = true;
        yield { type: "tool_call", id: (b.id as string) || newToolCallId(name), name, arguments: JSON.stringify(args) };
      }
    }
    return;
  }

  if (ev.type === "result") yield* resultFrameEvents(ev, state, validToolNames);
}

/**
 * The CLI's closing `result` frame: the rest of the text, the calls the
 * model wrote as text, then `done`. An errored frame is an error event and
 * nothing else.
 */
function* resultFrameEvents(
  ev: Record<string, unknown>,
  state: CliStreamState,
  validToolNames: Set<string>,
): Generator<StreamEvent> {
  // An errored `result` frame (is_error) carries a FAILURE message in
  // `result`, not model output — e.g. the CLI emits "Invalid API key ·
  // Please run /login" when logged out, or an execution/max-turns error.
  // Yielding it as `text` lets that error string masquerade as a real
  // assistant reply (it was being accepted as an LLM "summary" and
  // persisted OVER real history during compaction — irreversible loss).
  // Surface a structured `error` event so every caller can fall back or
  // show an error instead of swallowing the message as content.
  if (ev.is_error === true) {
    const errText =
      typeof ev.result === "string" && ev.result.trim()
        ? ev.result.trim()
        : `Claude CLI reported an error result${typeof ev.subtype === "string" ? ` (${ev.subtype})` : ""}`;
    logger.warn(`[claude] error result frame: ${redactCredentials(errText).slice(0, 200)}`);
    yield { type: "error", error: errText };
    return;
  }
  const result = typeof ev.result === "string" ? ev.result : "";
  if (result.length > state.prevText.length) {
    state.fullText = result;
    const remaining = result.slice(state.prevText.length);
    const clean = stripToolCallBlocks(remaining, validToolNames);
    // Don't trim — preserves whitespace at chunk boundaries (was eating leading spaces between sentences)
    if (clean) yield { type: "text", delta: clean };
    state.prevText = result;
  }
  state.usage = (ev.usage as Record<string, number>) || {};
  // The terminal `result` frame restates the turn's stop_reason at top
  // level — authoritative even if the message_delta frame was missed.
  if (typeof ev.stop_reason === "string") state.stopReason = ev.stop_reason;
  logger.info(`[claude] Done: ${result.slice(0, 100).replace(/\n/g, "\\n")}...`);

  // Parse tool calls from full response ONLY if we didn't already emit
  // native tool_use blocks from the assistant event — prevents duplicate
  // emission when Opus uses native tool_use (which my text parser would
  // also match against the textual representation).
  //
  // Text calls go through the canonical extractor, the one parser every
  // adapter's text rescue uses: offered tool names only, and a truncated
  // payload never dispatches.
  if (!state.emittedNativeTools) {
    const toolCalls = extractToolCallsFromText(state.fullText, validToolNames).toolCalls;
    for (const tc of toolCalls) {
      const redactedArgs = tc.arguments.slice(0, 100).replace(/(?:password|secret|token|key|api_key|apiKey|authorization|bearer)["']?\s*[:=]\s*["']?[^"',}\s]{3}[^"',}]*/gi, (m) => m.slice(0, m.indexOf(":") + 4) + "***REDACTED***");
      logger.info(`[claude] Tool call: ${tc.name}(${redactedArgs})`);
      yield { type: "tool_call", id: newToolCallId(tc.name), name: tc.name, arguments: tc.arguments };
    }
    // Diagnostic: if response CONTAINS "tool_calls" text but parser found
    // nothing, log it — helps catch future CLI output-format changes.
    if (toolCalls.length === 0 && /"tool_calls"/.test(state.fullText)) {
      logger.warn(`[claude] WARNING: response contains "tool_calls" but parser extracted 0 calls. Response head: ${state.fullText.slice(0, 300).replace(/\n/g, "\\n")}`);
    }
  }
  yield buildDoneEvent(state);
}

/** Handle the trailing buffer that didn't end with a newline. Only the
 *  `result` event matters here — partial stream_event / assistant frames
 *  are dropped (they'd already have come through as complete lines). */
export function* processLeftoverBuffer(
  buffer: string,
  state: CliStreamState,
  validToolNames: Set<string>,
): Generator<StreamEvent> {
  if (!buffer.trim()) return;
  let event: unknown;
  try { event = JSON.parse(buffer); } catch { return; }
  const ev = event as Record<string, unknown>;
  if (ev.type !== "result") return;
  state.fullText = typeof ev.result === "string" ? ev.result : state.fullText;
  state.usage = (ev.usage as Record<string, number>) || {};
  if (typeof ev.stop_reason === "string") state.stopReason = ev.stop_reason;
  const toolCalls = extractToolCallsFromText(state.fullText, validToolNames).toolCalls;
  const clean = stripToolCallBlocks(state.fullText, validToolNames);
  if (clean.trim() && clean.length > state.prevText.length) yield { type: "text", delta: clean.trim() };
  for (const tc of toolCalls) {
    yield { type: "tool_call", id: newToolCallId(tc.name), name: tc.name, arguments: tc.arguments };
  }
}

export function buildDoneEvent(state: CliStreamState): StreamEvent {
  return {
    type: "done",
    usage: {
      inputTokens: state.usage.input_tokens || 0,
      outputTokens: state.usage.output_tokens || 0,
      cacheReadTokens: state.usage.cache_read_input_tokens,
      cacheCreateTokens: state.usage.cache_creation_input_tokens,
    },
    stopReason: state.stopReason,
  };
}
