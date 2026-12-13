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
import { defaultStallCapture } from "./rolling-stall-profile.js";

afterAll(() => {
  delete process.env.LAX_LOOP_SENTINEL_ROLLING;
  rmSync(env.dir, { recursive: true, force: true });
});

const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } as never;

describe("rolling stall profile default", () => {
  it("is on with no setting, and off with LAX_LOOP_SENTINEL_ROLLING=0", () => {
    expect(defaultStallCapture(log).recordsStall).toBe(true);
    process.env.LAX_LOOP_SENTINEL_ROLLING = "0";
    expect(defaultStallCapture(log).recordsStall).toBe(false);
  });
});
