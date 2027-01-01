// The rolling stall profile is on unless turned off: the stalls users feel are
// shorter than the post-stall profile's threshold, so without it none is recorded.
import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync } from "node:fs";

const env = vi.hoisted(() => {
  const dir = `${process.env.TEMP ?? process.env.TMPDIR ?? "/tmp"}/lax-rolling-default-${process.pid}-${Date.now()}`;
  process.env.LAX_DATA_DIR = dir;
  delete process.env.LAX_LOOP_SENTINEL_ROLLING;
  return { dir };
});
import { createEventLoopSentinel } from "./event-loop-sentinel.js";
import { defaultStallCapture } from "./rolling-stall-profile.js";

afterAll(() => {
  delete process.env.LAX_LOOP_SENTINEL_ROLLING;
  rmSync(env.dir, { recursive: true, force: true });
});

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never;

// What the macOS rule is for: started as the server starts it, the sentinel
// leaves the main thread unsignalled on macOS, so a blocked open can finish.
// First in the file: the cases below start a sampler that keeps running.
describe.runIf(process.platform === "darwin")("the sentinel on macOS", () => {
  it("sends the main thread no sampling signals", async () => {
    delete process.env.LAX_LOOP_SENTINEL_ROLLING;
    const sentinel = createEventLoopSentinel({ logger: log, observer: null });
    sentinel.start();
    await new Promise((r) => setTimeout(r, 100));
    const before = process.resourceUsage().signalsCount;
    await new Promise((r) => setTimeout(r, 500));
    const signals = process.resourceUsage().signalsCount - before;
    sentinel.stop();
    expect(signals).toBeLessThan(10); // a 5 ms sampler sends about 80
  });
});

describe("rolling stall profile default", () => {
  it("is on with no setting, and off with LAX_LOOP_SENTINEL_ROLLING=0", () => {
    delete process.env.LAX_LOOP_SENTINEL_ROLLING;
    expect(defaultStallCapture(log, "linux")?.recordsStall).toBe(true);
    process.env.LAX_LOOP_SENTINEL_ROLLING = "0";
    expect(defaultStallCapture(log, "linux")?.recordsStall).toBe(false);
  });

  // Sampling signals restart a file open macOS is still approving, forever.
  it("takes no CPU profile on macOS unless asked for", () => {
    delete process.env.LAX_LOOP_SENTINEL_ROLLING;
    expect(defaultStallCapture(log, "darwin")).toBeNull();
    process.env.LAX_LOOP_SENTINEL_ROLLING = "0";
    expect(defaultStallCapture(log, "darwin")).toBeNull();
    process.env.LAX_LOOP_SENTINEL_ROLLING = "1";
    expect(defaultStallCapture(log, "darwin")?.recordsStall).toBe(true);
  });
});
