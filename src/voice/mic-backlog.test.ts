import { afterEach, describe, expect, it, vi } from "vitest";
import { createMicBacklog, EARLY_MIC_SECONDS } from "./mic-backlog.js";

const frame = (value: number, length = 1600) => new Int16Array(length).fill(value); // 100 ms
const values = (frames: Int16Array[]) => frames.map((f) => f[0]);

afterEach(() => { vi.useRealTimers(); });

describe("mic backlog", () => {
  it("hands frames back in order, once", () => {
    const backlog = createMicBacklog({ newestSeconds: 1 });
    for (const v of [1, 2, 3]) backlog.hold(frame(v));
    expect(values(backlog.take())).toEqual([1, 2, 3]);
    expect(backlog.take()).toEqual([]);
  });

  it("newestSeconds drops the oldest audio, counted in samples, and counts afresh after a take", () => {
    const backlog = createMicBacklog({ newestSeconds: 0.3 });
    for (const v of [1, 2, 3]) backlog.hold(frame(v));
    backlog.hold(frame(4, 2400));
    expect(values(backlog.take())).toEqual([3, 4]);
    for (const v of [5, 6, 7]) backlog.hold(frame(v));
    expect(values(backlog.take())).toEqual([5, 6, 7]);
  });

  it("newestSeconds never hands back audio older than that, though a muted mic left room for it", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const backlog = createMicBacklog({ newestSeconds: EARLY_MIC_SECONDS });
    backlog.hold(frame(1));
    vi.advanceTimersByTime(60_000);
    backlog.hold(frame(2));
    expect(values(backlog.take())).toEqual([2]);
  });

  it("firstFrames keeps the first frames and ignores the rest", () => {
    const backlog = createMicBacklog({ firstFrames: 2 });
    for (const v of [1, 2, 3]) backlog.hold(frame(v));
    expect(values(backlog.take())).toEqual([1, 2]);
  });

  it("keeps a copy, so a reused transport buffer does not change what was said", () => {
    const backlog = createMicBacklog({ newestSeconds: 1 });
    const shared = frame(7);
    backlog.hold(shared);
    shared.fill(0);
    expect(values(backlog.take())).toEqual([7]);
  });
});
