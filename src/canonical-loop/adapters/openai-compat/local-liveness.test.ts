import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchLocalCall } from "./local-liveness.js";
import type { AdapterReport } from "../../adapter-contract.js";

const BASES = { ollama: "http://127.0.0.1:11434/v1", "lm studio": "http://127.0.0.1:1234/v1" };
let answer: () => Promise<Response>;
let asked: string[];

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  answer = async () => new Response("{}");
  vi.stubGlobal("fetch", vi.fn((url: string) => { asked.push(url); return answer(); }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe.each(Object.entries(BASES))("a silent call to %s", (_name, base) => {
  const start = () => {
    const reports: AdapterReport[] = [];
    let reading = 0;
    const watch = watchLocalCall(base, (r) => reports.push(r), () => { reading++; });
    return { watch, reports, reading: () => reading };
  };

  it("stays alive for as long as the runtime answers", async () => {
    const { watch, reports, reading } = start();
    watch.sent();
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(reports.length).toBeGreaterThanOrEqual(50);
    expect(reports[0]).toEqual({ kind: "heartbeat", silent: true });
    expect(reading()).toBe(reports.length);
    expect(asked[0]).toBe(`${base}/models`);
    watch.stop();
    const before = reports.length;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(reports).toHaveLength(before);
  });

  it("reports nothing when the runtime is gone, so the watchdog ends it", async () => {
    answer = async () => { throw new TypeError("fetch failed"); };
    const { watch, reports } = start();
    watch.sent();
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(reports).toEqual([]);
    watch.stop();
  });

  it("asks nothing while the model streams, or before the request is sent", async () => {
    const { watch, reports, reading } = start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toEqual([]);
    expect(reports.length, "waiting for the GPU is alive").toBeGreaterThan(0);
    watch.sent();
    for (let i = 0; i < 20; i++) { watch.heard(); await vi.advanceTimersByTimeAsync(10_000); }
    expect(asked).toEqual([]);
    expect(reading()).toBe(0);
    watch.stop();
  });
});
