// One round-trip through the Anthropic transport. Iterates the transport's
// AsyncIterable<TransportEvent>, accumulates text + tool calls, and
// reports each event back through the canonical contract.
//
// Mid-stream interrupt: Anthropic's streaming model does in-stream tool
// execution — one runTurn can include many model iterations + tool calls
// without returning. If the user types a course-correction during that,
// the inject queue receives the message but driveTurn doesn't re-fire
// until this runTurn returns. To stay responsive, we poll the inject
// queue at the top of each stream event; on a hit we flag
// interruptedByInject and bail. The caller flips its own aborted flag
// and aborts the transport's signal — the next driveTurn drains the
// inject and the model sees the user's text on its very next API call.

import type { AdapterReport } from "../../adapter-contract.js";
import { hasInjects } from "../../../agent-loop/inject-queue.js";
import { refusalError } from "../model-stop.js";
import { parseArgs } from "../tool-call-text-repair.js";
import { forwardRetryNotice, withTransportRetry } from "../transport-retry.js";
import { redactCredentials } from "../../../security/secrets/credentials.js";
import { carriedErrorFields } from "../../../provider-error.js";
import type { ImageRepair } from "../image-repair/index.js";
import type {
  AnthropicTransport,
  AnthropicTransportRequest,
  StreamConsumeResult,
  TransportEvent,
  TransportMessage,
} from "./types.js";

export interface StreamConsumeDeps {
  isAborted: () => boolean;
  sessionId?: string;
  /** The adapter's image repair: a request refused for its images is
   *  changed and sent again (image-repair/). */
  images?: ImageRepair<TransportMessage>;
}

/**
 * Words for the user: a piece of the model's text, or a whole progress update.
 * Both are shown and kept as what the model said. An update is set off from
 * the words around it, since it is a block of its own; the text blocks are
 * also kept apart as they came, for the request that sends the thinking
 * blocks back (canonical-to-transport.ts).
 */
function recordWords(ev: Extract<TransportEvent, { type: "text" | "progress_update" }>, out: StreamConsumeResult, lastWasUpdate: boolean, report: (r: AdapterReport) => void): void {
  const update = ev.type === "progress_update";
  if (update && out.textWithoutUpdates === undefined) out.textWithoutUpdates = out.assembledText;
  else if (!update && out.textWithoutUpdates !== undefined) out.textWithoutUpdates += ev.delta;
  const setOff = out.assembledText.length > 0 && (update || lastWasUpdate);
  const delta = setOff ? `\n\n${ev.delta}` : ev.delta;
  out.assembledText += delta;
  report({ kind: "stream_chunk", body: { delta } });
}

/** The stream's closing frame: why it stopped, the thinking to send back,
 *  what it used, and a refusal as the error the chat shows. */
function recordStreamEnd(ev: Extract<TransportEvent, { type: "done" }>, out: StreamConsumeResult, report: (r: AdapterReport) => void): void {
  out.providerStop = ev.stopReason;
  if (ev.thinkingBlocks && ev.thinkingBlocks.length > 0) out.thinkingBlocks = ev.thinkingBlocks;
  if (ev.usage) {
    out.usageInputTokens = ev.usage.inputTokens;
    out.usageOutputTokens = ev.usage.outputTokens;
    out.cacheReadTokens = ev.usage.cacheReadTokens;
    out.cacheCreateTokens = ev.usage.cacheCreateTokens;
  }
  const refusal = refusalError(ev.stopReason);
  if (refusal) {
    if (!out.firstError) out.firstError = refusal;
    report({ kind: "error", ...refusal, retryable: false });
  }
}

export async function streamConsume(
  transport: AnthropicTransport,
  req: AnthropicTransportRequest,
  report: (r: AdapterReport) => void,
  deps: StreamConsumeDeps,
): Promise<StreamConsumeResult> {
  const out: StreamConsumeResult = {
    assembledText: "",
    assembledThinking: "",
    firstEventAt: undefined,
    toolCallIds: [],
    toolCalls: [],
    firstError: null,
    providerStop: undefined,
    usageInputTokens: undefined,
    usageOutputTokens: undefined,
    cacheReadTokens: undefined,
    cacheCreateTokens: undefined,
    interruptedByInject: false,
  };
  const send = deps.images?.open(req);
  let lastWasUpdate = false;
  try {
    for await (const ev of withTransportRetry(() => transport.stream(send?.current() ?? req), {
      label: "anthropic",
      signal: req.signal,
      isAborted: deps.isAborted,
      repair: send?.repair,
    })) {
      if (deps.isAborted()) break;
      // Mid-stream user interrupt. Anthropic's streaming model does
      // in-stream tool execution: one runTurn can include many model
      // iterations + tool calls without returning. If the user types
      // a course-correction during that, the inject queue receives
      // the message but driveTurn doesn't re-fire (and drainInjects
      // doesn't run) until this runTurn returns. Result: the user's
      // "don't ever use AI Import" sits unseen for minutes while the
      // agent keeps doing the thing they're trying to stop.
      //
      // Fix: poll the inject queue at the top of each stream event.
      // When the user types, flag interruptedByInject and bail —
      // the caller aborts the transport's signal so the runTurn
      // returns cleanly, then driveTurn drains the inject and the
      // model sees it on its very next API call. Whatever the model
      // was about to say next gets discarded; that's the right
      // tradeoff — the user explicitly intervened.
      if (deps.sessionId && hasInjects(deps.sessionId)) {
        out.interruptedByInject = true;
        break;
      }
      if (forwardRetryNotice(ev, report)) continue;
      if ((ev.type === "text" || ev.type === "thinking" || ev.type === "progress_update" || ev.type === "tool_call") && out.firstEventAt === undefined) {
        out.firstEventAt = Date.now();
      }
      if (ev.type === "text" || ev.type === "progress_update") {
        if (ev.delta.length === 0) continue;
        recordWords(ev, out, lastWasUpdate, report);
        lastWasUpdate = ev.type === "progress_update";
        continue;
      }
      if (ev.type === "thinking") {
        if (ev.delta.length > 0) {
          out.assembledThinking += ev.delta;
          report({ kind: "reasoning_chunk", delta: ev.delta });
        } else {
          // Reasoning that returns no text: at work, with nothing to show.
          report({ kind: "heartbeat" });
        }
        continue;
      }
      if (ev.type === "tool_input") {
        report({ kind: "heartbeat", writing: ev.name });
        continue;
      }
      if (ev.type === "tool_call") {
        out.toolCallIds.push(ev.id);
        // Keep the full call so runTurn can persist it on the finalized
        // assistant message (content.toolCalls) — the history-replay pair for
        // the tool_result rows the loop feeds back next turn.
        out.toolCalls.push({ id: ev.id, name: ev.name, arguments: ev.arguments });
        report({
          kind: "tool_call_requested",
          call: {
            toolCallId: ev.id,
            tool: ev.name,
            args: parseArgs(ev.arguments),
          },
        });
        continue;
      }
      if (ev.type === "tool_observed") {
        // The provider ran this tool out of band (CLI/MCP subprocess). Record
        // its NAME for op-category telemetry only — it already executed, so it
        // must NOT join out.toolCallIds (an outstanding call would change the
        // turn's terminalReason).
        report({ kind: "tool_observed", tool: ev.name, ...(ev.arguments ? { arguments: ev.arguments } : {}) });
        continue;
      }
      if (ev.type === "error") {
        // Routine errors come through as adapter_reports (PRD §15 H).
        // We capture the FIRST error and propagate via TurnResult.
        if (!out.firstError) {
          out.firstError = { code: ev.code, message: redactCredentials(ev.message) };
        }
        report({
          kind: "error",
          code: ev.code,
          message: redactCredentials(ev.message),
          retryable: ev.retryable === true,
          ...carriedErrorFields(ev),
        });
        continue;
      }
      if (ev.type === "done") {
        recordStreamEnd(ev, out, report);
        continue;
      }
    }
  } catch (e) {
    // Defensive: contract H says routine errors come via report,
    // not exceptions. If the transport throws, convert into an error
    // report and proceed. We never re-throw out of runTurn.
    const message = redactCredentials((e as Error).message ?? String(e));
    if (!out.firstError) out.firstError = { code: "transport_exception", message };
    report({ kind: "error", code: "transport_exception", message, retryable: false });
  }
  return out;
}
