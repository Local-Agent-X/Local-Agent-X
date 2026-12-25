// Per-turn driver for an acquired warm process. Writes one user-message
// JSON-line to stdin, demuxes stdout frames via the process's
// activeListener, and yields StreamEvents. Releases the process back to
// the pool ONLY once the turn's `result` frame has been consumed; if the
// consumer bails early (inject / stop), the CLI is still generating and
// the process is evicted instead of pooled (see the finally block).
//
// Wire format mirrors stream-cli.ts so callers can swap paths
// transparently. Per-prompt protocol (validated by the spike):
//   stdin  : `{"type":"user","message":{"role":"user","content":"..."}}\n`
//   stdout : sequence of JSON frames ending with `{"type":"result", ...}`

import { ReplyParts } from "../../providers/reply-parts.js";
import type { StreamEvent } from "../types.js";
import { maskErrorText } from "../../security/secrets/index.js";
import { createLogger } from "../../logger.js";
import { killProcessTree } from "../../process-tree-kill.js";
import { acquire, release } from "./pool.js";
import { NATIVE_CLI_TOOL_SET } from "../stream-cli/cli-args.js";
import type { WarmPoolKey } from "./types.js";

const logger = createLogger("anthropic-client.warm-pool.stream");

export interface WarmPromptOptions {
  prompt: string;
  signal?: AbortSignal;
}

/**
 * One wake-up of the read loop. Exactly one of these is true:
 *   - `frame`  — a stdout frame arrived (the normal case)
 *   - `dead`   — the process died; re-check state instead of waiting for a
 *                frame that will never come
 *   - `done`   — end of stream
 */
interface WakeUp {
  done: boolean;
  frame?: unknown;
  dead?: boolean;
}

export async function* streamViaWarmPool(
  key: WarmPoolKey,
  opts: WarmPromptOptions,
): AsyncGenerator<StreamEvent> {
  const wp = await acquire(key);
  let released = false;
  let aborted = false;
  // True only once the turn's `result` frame has been consumed. Read in the
  // finally to decide pool-vs-evict: releasing a still-generating process
  // (finished === false) hands its tail frames to the next acquirer.
  let finished = false;

  // Frame queue + the single pending resolver for the read loop below. Hoisted
  // above onAbort so the abort path can wake the loop too.
  const queue: unknown[] = [];
  let resolveNext: ((v: WakeUp) => void) | null = null;
  /** Resolve a pending read with "the process is gone — go re-check state". */
  const wakeDriver = (): void => {
    if (!resolveNext) return;
    const r = resolveNext;
    resolveNext = null;
    r({ done: false, dead: true });
  };

  // Two abort modes, distinguished by the AbortSignal's `reason`:
  //   - reason matches /idle|stalled|stop/i → KILL the warm process. The
  //     model is wedged or the user pressed stop; we need to free the
  //     subprocess so it stops burning Anthropic tokens.
  //   - any other reason (or no reason) → DRAIN silently. This is the
  //     gentle path for session-turn-lock evictions and similar internal
  //     cleanup — preserves the warm process for the next turn.
  const onAbort = () => {
    aborted = true;
    const reason = opts.signal?.reason;
    const reasonText =
      reason instanceof Error ? reason.message :
      typeof reason === "string" ? reason : "";
    if (/idle|stalled|stop/i.test(reasonText)) {
      killProcessTree(wp.proc, "SIGKILL"); // reap the claude → mcp-bridge subtree
      wp.state = "dead";
      // Wake the driver ourselves. SIGKILL delivery is asynchronous, and on a
      // process that is ALREADY dead no "exit" fires at all — so without this
      // the abort would leave the loop below awaiting a frame forever, which
      // is precisely how the 600s idle watchdog failed to rescue the wedged
      // background lane on 2026-07-26.
      wakeDriver();
    }
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    wp.activeListener = (frame: unknown) => {
      if (resolveNext) {
        const r = resolveNext;
        resolveNext = null;
        r({ done: false, frame });
      } else {
        queue.push(frame);
      }
    };
    // The second resolver. Without one, the only way out of the await below
    // was a stdout frame — so a dead process meant an eternal await.
    wp.deathListener = wakeDriver;

    const userMsg = JSON.stringify({
      type: "user",
      message: { role: "user", content: opts.prompt },
    }) + "\n";
    wp.proc.stdin.write(userMsg);

    let fullText = "";
    const parts = new ReplyParts();
    let usage: WarmUsage = {};
    let stopReason: string | undefined;

    while (!finished) {
      let next: WakeUp;
      if (queue.length > 0) {
        next = { done: false, frame: queue.shift() };
      } else if (wp.state === "dead") {
        yield { type: "error", error: `warm process died: ${maskErrorText(wp.stderr).slice(-300) || "no output"}` };
        return;
      } else {
        next = await new Promise<WakeUp>((r) => { resolveNext = r; });
      }
      // Woken by death rather than by a frame. Loop again rather than erroring
      // here: any frames the process emitted before dying are still in `queue`
      // and must be drained first — only once it is empty does the `dead`
      // branch above turn this into the error event.
      if (next.dead) continue;
      if (next.done) break;

      const events = processFrame(next.frame as Record<string, unknown>, {
        getAborted: () => aborted,
        parts,
        getFullText: () => fullText,
        appendText: (t) => { fullText += t; },
        setUsage: (u) => { usage = u; },
        getStopReason: () => stopReason,
        setStopReason: (s) => { stopReason = s; },
      });
      for (const ev of events) {
        yield ev;
        if (ev.type === "done") {
          finished = true;
          break;
        }
      }
      // result frame also signals end-of-turn even if processFrame yielded
      // nothing (e.g. fully-drained abort case).
      if ((next.frame as Record<string, unknown>).type === "result") {
        finished = true;
      }
    }
  } finally {
    wp.activeListener = null;
    // Drop the wake hook with the frame listener — this driver is done, and a
    // later death on a pooled process must not resolve a stale closure.
    wp.deathListener = null;
    resolveNext = null;
    if (!released) {
      released = true;
      // If the consumer bailed before the turn's `result` frame arrived
      // (mid-stream inject / stop, which .return()s this generator), the
      // CLI is STILL generating the old turn. Returning it to the pool as
      // reusable would hand the next acquirer this turn's remaining frames —
      // and the old turn's result frame would terminate the new turn
      // instantly, so the model appears to ignore the inject. We can't drain
      // to the result here without blocking the bail (the point of an inject
      // is to be responsive), so evict the process instead. Correctness over
      // preserving one warm slot; the next acquire spawns a fresh one.
      if (!finished && wp.state !== "dead") {
        killProcessTree(wp.proc, "SIGKILL"); // reap the claude → mcp-bridge subtree
        wp.state = "dead";
      }
      release(wp);
    }
    if (opts.signal) opts.signal.removeEventListener("abort", onAbort);
  }
}

interface WarmUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface FrameContext {
  getAborted: () => boolean;
  /** Each message of the run (one after every tool the CLI runs) is a part of the reply. */
  parts: ReplyParts;
  getFullText: () => string;
  appendText: (delta: string) => void;
  setUsage: (u: WarmUsage) => void;
  getStopReason: () => string | undefined;
  setStopReason: (s: string) => void;
}

/** Translate one CLI stdout frame into zero or more StreamEvents. Caller
 *  iterates until a `done` event is yielded (end of turn). Exported for the
 *  parser test (mirrors stream-cli's processStreamLine seam). */
export function* processFrame(frame: Record<string, unknown>, ctx: FrameContext): Generator<StreamEvent> {
  const t = frame.type as string | undefined;

  // If the consumer aborted, drain frames silently until the CLI's
  // natural `result` arrives. We MUST keep reading stdout — otherwise
  // the next acquired prompt would race the old turn's tail and the
  // CLI's stdin/stdout demux gets confused. Suppressing yields keeps
  // the consumer clean; suppressing the early return keeps the
  // process reusable.
  if (ctx.getAborted()) return;

  // stream_event with content_block_delta → text deltas
  if (t === "stream_event") {
    const inner = frame.event as Record<string, unknown> | undefined;
    if (inner?.type === "message_start") ctx.parts.begin();
    // message_delta carries the turn's stop_reason (end_turn / tool_use / …).
    if (inner?.type === "message_delta") {
      const d = inner.delta as Record<string, unknown> | undefined;
      if (typeof d?.stop_reason === "string") ctx.setStopReason(d.stop_reason);
    }
    if (inner?.type === "content_block_delta") {
      const delta = inner.delta as Record<string, unknown> | undefined;
      if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text.length > 0) {
        ctx.appendText(delta.text);
        yield { type: "text", delta: ctx.parts.show(delta.text) };
      }
    }
    return;
  }

  // assistant frame may contain tool_use blocks. MCP-prefixed names are
  // handled by the CLI's bridge subprocess (executed in-CLI; result fed
  // back automatically) — we just emit `mcp_activity` so the UI can
  // render an activity card. Non-MCP tool_use yields a `tool_call` event
  // so the agent loop can dispatch externally.
  if (t === "assistant") {
    const msg = frame.message as Record<string, unknown> | undefined;
    const content = msg?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, unknown>>) {
      if (block?.type !== "tool_use" || typeof block.name !== "string") continue;
      const argStr = JSON.stringify(block.input ?? {});
      const name = block.name as string;
      if (NATIVE_CLI_TOOL_SET.has(name) || name.startsWith("mcp__")) {
        // Native Claude tools (e.g. WebSearch) and MCP-bridged tools both run
        // inside the CLI subprocess; surfacing them as a tool_call would make
        // the outer loop re-dispatch a tool it doesn't own → spurious BLOCKED.
        yield { type: "mcp_activity", name, arguments: argStr };
      } else {
        const id = (typeof block.id === "string" && block.id) ? block.id : `${name}_${Date.now().toString(36)}`;
        yield { type: "tool_call", id, name, arguments: argStr };
      }
    }
    return;
  }

  // result frame = end of turn. Yield done.
  if (t === "result") {
    // An errored `result` frame (is_error) carries a FAILURE message, not
    // model output (e.g. "Invalid API key · Please run /login" when the CLI
    // is logged out). Emitting it as `text` let the error string pose as a
    // real reply — it was being persisted as a compaction "summary" over
    // real history. Surface a structured `error` event instead. Mirrors the
    // cold-spawn seam in stream-cli/stream-parse.ts — keep the two in sync.
    if (frame.is_error === true) {
      const errText =
        typeof frame.result === "string" && frame.result.trim()
          ? frame.result.trim()
          : `Claude CLI reported an error result${typeof frame.subtype === "string" ? ` (${frame.subtype})` : ""}`;
      yield { type: "error", error: errText };
      return;
    }
    const u = frame.usage as WarmUsage | undefined;
    const usage: WarmUsage = u && typeof u === "object" ? u : {};
    ctx.setUsage(usage);
    // result frame restates stop_reason at top level — authoritative.
    if (typeof frame.stop_reason === "string") ctx.setStopReason(frame.stop_reason);
    // DEBUG: inspect raw usage shape so we can see whether the CLI
    // surfaces cache_read_input_tokens / cache_creation_input_tokens
    // under OAuth subscription auth. Drop once cache fields are
    // confirmed in soak rows.
    try {
      logger.info(`[warm-pool] usage-keys=${Object.keys(usage).join(",")} usage-json=${JSON.stringify(usage).slice(0, 500)}`);
    } catch { /* ignore */ }
    // If no streamed deltas arrived (no --include-partial-messages
    // support, or the model emitted a single content block), back-fill
    // from result text.
    const resultText = typeof frame.result === "string" ? frame.result : "";
    const fullText = ctx.getFullText();
    if (resultText.length > fullText.length) {
      const tail = resultText.slice(fullText.length);
      if (tail.length > 0) yield { type: "text", delta: ctx.parts.show(tail) };
    }
    yield {
      type: "done",
      usage: {
        inputTokens: usage.input_tokens || 0,
        outputTokens: usage.output_tokens || 0,
        cacheReadTokens: usage.cache_read_input_tokens,
        cacheCreateTokens: usage.cache_creation_input_tokens,
      },
      stopReason: ctx.getStopReason(),
    };
    return;
  }

  // Other frames (system, user-replay, rate_limit_event) — ignored. The
  // text deltas already covered content; replay frames would re-emit
  // what we've already streamed.
}
