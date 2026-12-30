import { describe, expect, it } from "vitest";
import { describeEnd } from "./crash-cause";
import type { MemorySample } from "./contract/desktop-exit.js";

const GIB = 1024 ** 3;
const startedAt = "2026-12-30T03:03:32.801Z";
const bootedBefore = new Date("2026-12-25T17:23:08Z");
const noticedAt = "2026-12-30T05:02:52.772Z";
const end = (exitCode: number | null, memory: MemorySample[] = []) =>
  describeEnd({ exit: { pid: 46764, noticedAt, exitCode, memory }, startedAt, bootedAt: bootedBefore }).join("\n");

describe("describeEnd", () => {
  it("tells a kill, a crash and running out of memory apart", () => {
    for (const killed of [1, 0xffffffff]) expect(end(killed)).toContain("another program ended it");
    for (const crashed of [0xc0000005, 0xc0000409, 0x80000003]) expect(end(crashed)).toContain("it crashed");
    for (const memory of [0xe0000008, 0xc0000017, 0xc000012d]) expect(end(memory)).toContain("memory");
  });

  it("gives a code it does not know as the number, with no guess", () => {
    expect(end(0xdead)).toContain("Exit code 0xdead: not one this report can explain.");
    expect(end(null)).toContain("Its exit code could not be read.");
  });

  it("gives the last memory reading and the lowest", () => {
    const at = (n: number) => `2026-12-30T05:02:${n}.000Z`;
    const text = end(1, [
      { at: at(40), freeRam: 20 * GIB, freeCommit: 14 * GIB, commitLimit: 110 * GIB },
      { at: at(45), freeRam: 9 * GIB, freeCommit: 0.5 * GIB, commitLimit: 110 * GIB },
      { at: at(50), freeRam: 12 * GIB, freeCommit: 3 * GIB, commitLimit: 113 * GIB },
    ]);
    expect(text).toContain("12.0 GB of RAM free (lowest 9.0 GB)");
    expect(text).toContain("3.0 GB left of the 113.0 GB");
    expect(text).toContain("(lowest 0.5 GB)");
  });

  it("leaves out the page file where the system does not report it", () => {
    const text = end(null, [{ at: noticedAt, freeRam: GIB, freeCommit: null, commitLimit: null }]);
    expect(text).toContain("1.0 GB of RAM free");
    expect(text).not.toContain("page file");
  });

  it("says the computer restarted when it did, and otherwise that nothing was recorded", () => {
    const restarted = new Date("2026-12-30T06:00:00Z");
    expect(describeEnd({ exit: null, startedAt, bootedAt: restarted })[0]).toContain("The computer started again at 2026-12-30T06:00:00.000Z");
    expect(describeEnd({ exit: null, startedAt, bootedAt: bootedBefore })[0]).toContain("Not recorded");
  });
});
