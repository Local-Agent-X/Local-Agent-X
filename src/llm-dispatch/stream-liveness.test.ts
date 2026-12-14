// A build judgment on a local model is stopped for a fact about its stream
// (no first token, no new token, the ceiling), never at a hosted model's
// 10-20 s limit (worker parity audit, gap 33).
import { describe, expect, it } from "vitest";
import { LivenessStop, readLiveStream, type StreamLiveness } from "./stream-liveness.js";

/** A response whose body sends each [delayMs, line] in turn, then ends
 *  unless `hang` keeps it open. */
function streamed(parts: Array<[number, string]>, hang = false): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    async start(c) {
      for (const [ms, line] of parts) {
        await new Promise((r) => setTimeout(r, ms));
        try { c.enqueue(enc.encode(line + "\n")); } catch { return; }
      }
      if (!hang) c.close();
    },
  }));
}
const quick: StreamLiveness = { firstTokenMs: 150, stallMs: 150, hardMs: 2_000 };

describe("readLiveStream", () => {
  it("joins Ollama's answer tokens; a thinking token keeps it alive without joining the answer", async () => {
    const res = streamed([[10, '{"thinking":"hm"}'], [100, '{"response":"{\\"ok\\":"}'], [100, '{"response":"true}"}'], [10, '{"done":true}']]);
    expect(await readLiveStream(res, "ollama", quick, new AbortController())).toBe('{"ok":true}');
  });

  it("reads an OpenAI-compatible SSE stream to [DONE]", async () => {
    const res = streamed([[10, 'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}'], [10, 'data: {"choices":[{"delta":{"content":"PASS"}}]}'], [10, "data: [DONE]"]]);
    expect(await readLiveStream(res, "openai", quick, new AbortController())).toBe("PASS");
  });

  it("a slow model is never cut while tokens keep coming", async () => {
    const parts: Array<[number, string]> = Array.from({ length: 8 }, () => [100, '{"response":"a"}'] as [number, string]);
    const res = streamed([...parts, [10, '{"done":true}']]);
    expect(await readLiveStream(res, "ollama", quick, new AbortController())).toBe("aaaaaaaa");
  });

  it("stops when no first token comes, and aborts the request", async () => {
    const ac = new AbortController();
    const err = await readLiveStream(streamed([], true), "ollama", quick, ac).catch((e) => e);
    expect(err).toBeInstanceOf(LivenessStop);
    expect((err as LivenessStop).reason).toBe("no-first-token");
    expect(ac.signal.aborted).toBe(true);
  });

  it("stops when tokens stop mid-answer", async () => {
    const err = await readLiveStream(streamed([[10, '{"response":"half"}']], true), "ollama", quick, new AbortController()).catch((e) => e);
    expect((err as LivenessStop).reason).toBe("stalled");
  });

  it("stops at the ceiling however lively the stream", async () => {
    const parts: Array<[number, string]> = Array.from({ length: 40 }, () => [50, '{"response":"a"}'] as [number, string]);
    const err = await readLiveStream(streamed(parts, true), "ollama", { ...quick, hardMs: 400 }, new AbortController()).catch((e) => e);
    expect((err as LivenessStop).reason).toBe("hard-cap");
  });
});

describe("readLiveStream's token counts", () => {
  it("hands the caller the chunk that carries them", async () => {
    let final: Record<string, unknown> | undefined;
    const res = new Response('{"response":"a"}\n{"response":"","done":true,"prompt_eval_count":42}\n', { status: 200 });
    await readLiveStream(res, "ollama", { firstTokenMs: 1000, stallMs: 1000, hardMs: 2000 }, new AbortController(), (f) => { final = f; });
    expect(final?.prompt_eval_count).toBe(42);
  });
});

describe("an error inside a 200 stream", () => {
  const quick = { firstTokenMs: 1000, stallMs: 1000, hardMs: 2000 };
  it("fails the call with LM Studio's own words (measured: an over-context prompt, streamed)", async () => {
    const res = new Response('data: {"error":{"message":"request (5884 tokens) exceeds the available context size (2048 tokens)"}}\n\n', { status: 200 });
    await expect(readLiveStream(res, "openai", quick, new AbortController())).rejects.toThrow(/5884 tokens\) exceeds the available context size/);
  });

  it("fails the call with Ollama's own words", async () => {
    const res = new Response('{"response":"half"}\n{"error":"model runner has unexpectedly stopped"}\n', { status: 200 });
    await expect(readLiveStream(res, "ollama", quick, new AbortController())).rejects.toThrow(/model runner has unexpectedly stopped/);
  });
});
