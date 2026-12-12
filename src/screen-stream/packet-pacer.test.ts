import { describe, it, expect } from "vitest";
import { PACE_FACTOR, PacketPacer, type PacerClock } from "./packet-pacer.js";

/** A clock whose timers run only when the test advances it. */
function fakeClock() {
  let t = 0;
  let timers: Array<{ at: number; fn: () => void }> = [];
  const clock: PacerClock = {
    now: () => t,
    later: (ms, fn) => {
      const timer = { at: t + ms, fn };
      timers.push(timer);
      return () => { timers = timers.filter((x) => x !== timer); };
    },
  };
  const advance = (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers = timers.filter((x) => x !== due);
      t = due.at;
      due.fn();
    }
    t = end;
  };
  return { clock, advance, now: () => t };
}

const packet = (bytes = 1200) => Buffer.alloc(bytes);

describe("PacketPacer", () => {
  it("sends a few packets at once and spreads the rest of a burst at the pacing rate", () => {
    const c = fakeClock();
    const sentAt: number[] = [];
    const pacer = new PacketPacer(2000, () => sentAt.push(c.now()), c.clock);
    for (let i = 0; i < 40; i += 1) pacer.push(packet());
    expect(sentAt.length).toBe(4); // the burst allowance
    c.advance(1000);
    expect(sentAt.length).toBe(40);
    // 36 more packets of 1200 bytes at 2000 kbps x PACE_FACTOR.
    const expectedMs = (36 * 1200 * 8) / (2000 * PACE_FACTOR);
    expect(sentAt[39]!).toBeGreaterThanOrEqual(expectedMs - 2);
    expect(sentAt[39]!).toBeLessThanOrEqual(expectedMs + 40);
  });

  it("keeps the order packets arrived in", () => {
    const c = fakeClock();
    const order: number[] = [];
    const pacer = new PacketPacer(400, (p) => order.push(p.readUInt8(0)), c.clock);
    for (let i = 0; i < 10; i += 1) pacer.push(Buffer.from([i, ...new Array(1000).fill(0)]));
    c.advance(400);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("drops packets that waited too long instead of building up delay", () => {
    const c = fakeClock();
    let sent = 0;
    const pacer = new PacketPacer(100, () => { sent += 1; }, c.clock);
    for (let i = 0; i < 100; i += 1) pacer.push(packet());
    c.advance(2000);
    const counts = pacer.takeCounts();
    expect(counts.sent).toBe(sent);
    expect(counts.dropped).toBeGreaterThan(0);
    expect(counts.sent + counts.dropped).toBe(100);
  });

  it("discards what an old encoder left waiting, and sends nothing after stop", () => {
    const c = fakeClock();
    let sent = 0;
    const pacer = new PacketPacer(400, () => { sent += 1; }, c.clock);
    for (let i = 0; i < 20; i += 1) pacer.push(packet());
    const before = sent;
    pacer.discardQueued();
    c.advance(1000);
    expect(sent).toBe(before);
    expect(pacer.takeCounts().dropped).toBe(20 - before);
    pacer.stop();
    pacer.push(packet());
    c.advance(1000);
    expect(sent).toBe(before);
  });

  it("paces faster after a step up", () => {
    const c = fakeClock();
    let sent = 0;
    const pacer = new PacketPacer(400, () => { sent += 1; }, c.clock);
    pacer.setBitrate(2000);
    for (let i = 0; i < 30; i += 1) pacer.push(packet());
    c.advance(100); // 2000 kbps x 2.5 = 625 bytes/ms: ~52 packets' worth in 100 ms
    expect(sent).toBe(30);
  });
});
