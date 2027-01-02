// A dropped connection mid-download made fetch throw a bare "terminated",
// which was all the update screen and update-health said (539c3b99, 2026-12).
import { afterEach, describe, it, expect, vi } from "vitest";
import { fetchUpdateBytes, STALL_MS, type UpdateGet } from "./update-download.js";

const body = (text: string, status = 200) => new Response(text, { status });
const dropped = () => Promise.reject(new TypeError("terminated"));

function gets(...answers: Array<() => Promise<Response>>): { get: UpdateGet; calls: () => number } {
  let n = 0;
  return { get: () => answers[Math.min(n++, answers.length - 1)](), calls: () => n };
}

describe("fetchUpdateBytes", () => {
  it("reads the body once more after a dropped connection", async () => {
    const g = gets(dropped, async () => body("bytes"));
    const got = await fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0);
    expect(got).toMatchObject({ ok: true, status: 200 });
    expect(got.bytes.toString()).toBe("bytes");
    expect(g.calls()).toBe(2);
  });

  it("says in words that the download was cut off when it drops twice", async () => {
    const g = gets(dropped, dropped);
    await expect(fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0))
      .rejects.toThrow(/The download of update 539c3b9 was interrupted twice \(the connection dropped: terminated\)\. Nothing was installed/);
    expect(g.calls()).toBe(2);
  });

  it("returns an HTTP error to the caller without trying again", async () => {
    const g = gets(async () => body("no", 404));
    expect(await fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0)).toMatchObject({ ok: false, status: 404 });
    expect(g.calls()).toBe(1);
  });
});

describe("a download that goes silent", () => {
  afterEach(() => { vi.useRealTimers(); });
  /** Sends a byte every `everyMs`, `count` times, then ends or goes silent. */
  const drip = (count: number, everyMs: number, ends: boolean): Response => new Response(new ReadableStream<Uint8Array>({
    async start(stream) {
      for (let i = 0; i < count; i++) {
        await new Promise((resolve) => setTimeout(resolve, everyMs));
        stream.enqueue(new Uint8Array([65]));
      }
      if (ends) stream.close();
    },
  }));

  it("is given up after a minute without a byte, before the answer or within it, and its connection closed", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const answers = [() => new Promise<Response>(() => {}), async () => drip(2, 1_000, false)];
    const got = fetchUpdateBytes((_url, { signal }) => { signals.push(signal); return answers[signals.length - 1](); }, "https://x/a.tar.gz", "update 539c3b9", 0);
    const failed = expect(got).rejects.toThrow(/interrupted twice \(the connection dropped: nothing arrived for 60 seconds\)/);
    await vi.advanceTimersByTimeAsync(STALL_MS * 2 + 5_000);
    await failed;
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("is never given up for being slow", async () => {
    vi.useFakeTimers();
    const g = gets(async () => drip(30, STALL_MS - 1_000, true));
    const got = fetchUpdateBytes(g.get, "https://x/a.tar.gz", "update 539c3b9", 0);
    await vi.advanceTimersByTimeAsync(STALL_MS * 30);
    expect((await got).bytes).toHaveLength(30);
    expect(g.calls()).toBe(1);
  });
});
