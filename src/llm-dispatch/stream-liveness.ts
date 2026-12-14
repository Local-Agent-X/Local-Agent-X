/**
 * How long a build judgment on a local model may take, decided by whether
 * the model is still producing tokens rather than by one clock.
 *
 * A build's judgments (the advisor, chunk review, scenario judge, step
 * planner) had fixed limits of 10-20 s, sized for hosted models. A local
 * model reading a several-thousand-token prompt spends most of that before
 * its first token, so every judgment timed out and the build fell back to
 * its fixed rules without saying so. Here the call streams and is stopped
 * only for a fact: no first token in `firstTokenMs` (counted from a loaded,
 * idle model: the caller waits for both before sending), no new token for
 * `stallMs`, or the `hardMs` ceiling. A fast model answers as fast as it can.
 */
export interface StreamLiveness {
  firstTokenMs: number;
  stallMs: number;
  hardMs: number;
}

export const JUDGMENT_LIVENESS: StreamLiveness = { firstTokenMs: 30_000, stallMs: 25_000, hardMs: 120_000 };

export class LivenessStop extends Error {
  constructor(readonly reason: "no-first-token" | "stalled" | "hard-cap", readonly ms: number) {
    super(reason === "no-first-token" ? `no first token in ${ms / 1000}s`
      : reason === "stalled" ? `no new token for ${ms / 1000}s` : `still answering at the ${ms / 1000}s ceiling`);
  }
}

/** One streamed line's worth: answer text, and whether it carried any token
 *  at all (a thinking token counts as alive without being answer text). */
type Delta = { text: string; alive: boolean; done: boolean; final?: Record<string, unknown> };

/** A runtime that fails after answering 200 says so inside the stream:
 *  Ollama as an `{"error": ...}` line, LM Studio as an SSE chunk carrying
 *  `error` (measured 2026-12-14: an over-context prompt, streamed, came back
 *  200 with the 400 inside). Read as text it is an empty answer with no
 *  reason; it is the call's failure, with the runtime's own words. */
export class RuntimeStreamError extends Error {}
function failIfError(o: { error?: unknown }): void {
  if (o.error === undefined) return;
  const e = o.error as { message?: unknown } | string;
  throw new RuntimeStreamError(`the runtime answered with an error: ${typeof e === "string" ? e : String(e?.message ?? JSON.stringify(e))}`);
}

function ollamaDelta(line: string): Delta {
  const o = JSON.parse(line) as { response?: string; thinking?: string; done?: boolean; error?: unknown };
  failIfError(o);
  return { text: o.response ?? "", alive: !!(o.response || o.thinking), done: !!o.done, ...(o.done ? { final: o } : {}) };
}

function openaiDelta(line: string): Delta {
  if (!line.startsWith("data:")) return { text: "", alive: false, done: false };
  const data = line.slice(5).trim();
  if (data === "[DONE]") return { text: "", alive: false, done: true };
  const o = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>; usage?: unknown; error?: unknown };
  failIfError(o);
  const d = o.choices?.[0]?.delta;
  // With stream_options.include_usage the counts ride a last chunk of their own.
  return { text: d?.content ?? "", alive: !!(d?.content || d?.reasoning_content || d?.reasoning), done: false, ...(o.usage ? { final: o } : {}) };
}

/**
 * Read a streamed reply (Ollama's NDJSON or OpenAI-compatible SSE) to the
 * end, aborting `ac` and throwing LivenessStop when the stream stops being
 * alive. The ceiling runs from this call. `onFinal` gets the chunk that
 * carries the runtime's token counts (Ollama's done line, an OpenAI usage
 * chunk), for the caller's prompt-fit check.
 */
export async function readLiveStream(
  res: Response, wire: "ollama" | "openai", liveness: StreamLiveness, ac: AbortController,
  onFinal?: (final: Record<string, unknown>) => void,
): Promise<string> {
  const parse = wire === "ollama" ? ollamaDelta : openaiDelta;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let stop: LivenessStop | null = null;
  const cut = (s: LivenessStop) => { stop = s; ac.abort(s); void reader.cancel().catch(() => {}); };
  const hard = setTimeout(() => cut(new LivenessStop("hard-cap", liveness.hardMs)), liveness.hardMs);
  let quiet = setTimeout(() => cut(new LivenessStop("no-first-token", liveness.firstTokenMs)), liveness.firstTokenMs);
  let text = "";
  let buffered = "";
  try {
    for (;;) {
      const { value, done } = await reader.read().catch((e) => { if (stop) throw stop; throw e; });
      if (stop) throw stop;
      if (done) break;
      buffered += decoder.decode(value, { stream: true });
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        const d = parse(line);
        text += d.text;
        if (d.final) onFinal?.(d.final);
        if (d.alive) {
          clearTimeout(quiet);
          quiet = setTimeout(() => cut(new LivenessStop("stalled", liveness.stallMs)), liveness.stallMs);
        }
        if (d.done) return text;
      }
    }
    if (stop) throw stop;
    return text;
  } finally {
    clearTimeout(hard);
    clearTimeout(quiet);
  }
}
