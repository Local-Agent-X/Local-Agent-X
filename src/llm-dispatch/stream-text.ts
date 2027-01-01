/**
 * One finished text from a streaming provider client, for a short side call.
 *
 * Every side call that reads a stream instead of a single HTTP response goes
 * through here: llm-dispatch's own Anthropic and Codex legs
 * (hosted.ts) and the classifiers' (classifiers/classify-with-llm-dispatch.ts).
 * Each of the four kept its own read loop, and they disagreed on the one rule
 * that matters: a reply that did not finish is no reply. An Anthropic auth
 * error was once accepted as a compaction summary and saved over real history;
 * the Anthropic loops learned to throw, the Codex loops never did, and kept
 * returning whatever text had arrived when the stream closed.
 *
 * Every function here throws when there is no finished reply, so the caller falls
 * back as it does for any failed call. Stopping at `maxChars` is the caller's
 * own cut, not a failure: the text so far is the answer.
 */

import { STREAM_CLOSED_STOP, type StreamChunk } from "../providers/adapter/types.js";

export interface StreamTextOptions {
  /** Stop reading once this many characters have arrived. */
  maxChars?: number;
  /** The call's own abort signal: a stream that closed because the caller ran
   *  out of time is reported as aborted, not as a provider fault. */
  signal?: AbortSignal;
}

interface AnthropicTextEvent { type: string; delta?: string; error?: string; stopReason?: string }
interface CodexTextEvent { type: string; delta?: string; stopReason?: string }

/** The Anthropic client reports a failed request as an `error` event (the CLI's
 *  "Please run /login", a dropped connection), but ends a stream that was cut
 *  (an abort, a body that closed early) like a finished one, minus the `done`
 *  event's `stopReason`. */
export async function anthropicStreamText(stream: AsyncIterable<AnthropicTextEvent>, opts: StreamTextOptions = {}): Promise<string> {
  let text = "";
  let finished = false;
  for await (const event of stream) {
    if (event.type === "error") throw new Error(event.error || "anthropic transport error");
    if (event.type === "text") text += event.delta || "";
    if (event.type === "done") finished = event.stopReason !== undefined;
    if (opts.maxChars !== undefined && text.length >= opts.maxChars) return text;
  }
  if (!finished) {
    throw new Error(opts.signal?.aborted ? "anthropic call aborted" : "anthropic stream closed before the reply finished");
  }
  return text;
}

/**
 * The Codex client throws on a refused request but ends a stream that closed
 * early (a dropped connection, its silence timer, an abort) the same way it
 * ends a finished one. The difference is the `done` event's `stopReason`,
 * which the API's terminal event sets and nothing else does; the chat adapter
 * reads it the same way (providers/adapters/codex-cli.ts).
 */
export async function codexStreamText(stream: AsyncIterable<CodexTextEvent>, opts: StreamTextOptions = {}): Promise<string> {
  let text = "";
  let finished = false;
  for await (const event of stream) {
    if (event.type === "text") text += event.delta || "";
    if (event.type === "done") finished = event.stopReason !== undefined;
    if (opts.maxChars !== undefined && text.length >= opts.maxChars) return text;
  }
  if (!finished) {
    throw new Error(opts.signal?.aborted ? "codex call aborted" : "codex stream closed before the reply finished");
  }
  return text;
}

/** The same, for a provider adapter's chunks (xAI's Responses API): a failed
 *  request is an `error` chunk, a stream that closed early ends with
 *  STREAM_CLOSED_STOP, and an abort with "abort". */
export async function responsesStreamText(stream: AsyncIterable<StreamChunk>, signal?: AbortSignal): Promise<string> {
  let text = "";
  let stop: string | undefined;
  for await (const chunk of stream) {
    if (chunk.type === "error") throw new Error(chunk.message);
    if (chunk.type === "text") text += chunk.delta;
    if (chunk.type === "done") stop = chunk.stopReason;
  }
  if (signal?.aborted || stop === "abort") throw new Error("responses call aborted");
  if (!stop || stop === STREAM_CLOSED_STOP) throw new Error("responses stream closed before the reply finished");
  return text;
}
