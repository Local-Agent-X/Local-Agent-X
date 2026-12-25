// A warm process's stderr arrives in chunks and is cut to a tail. Masking what
// had arrived so far took the first half of a key split between two chunks, and
// the second half then stood there unrecognized.
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write: () => true }, pid: 1, kill: () => true });
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof import("node:child_process")>()), spawn: () => proc }));
vi.mock("../mcp-config.js", () => ({ writeMcpConfig: () => null }));

import { spawnWarmProcess, stderrTail } from "./spawn.js";

afterEach(() => vi.restoreAllMocks());

describe("the tail of a warm process's stderr", () => {
  const RUN = "Zq8Rk2Wm5Tn9Xc4Vb7Lp";

  it.each([4080, 65_520, 200_000])("masks a key split between two chunks, %i characters in", (filler) => {
    const wp = spawnWarmProcess({ sessionId: "s", model: "m", systemPrompt: "" } as never, { onExit: () => {} } as never);
    const said = `${"l\n".repeat(filler / 2)}401 sent x-api-key sk-ant-ap`;
    for (let i = 0; i < said.length; i += 8192) proc.stderr.emit("data", Buffer.from(said.slice(i, i + 8192)));
    proc.stderr.emit("data", Buffer.from(`i03-${RUN}${RUN} refused\n`));
    expect(stderrTail(wp, 300)).toMatch(/401 sent x-api-key \[REDACTED\] refused\n$/);
    expect(wp.stderr.length).toBeLessThanOrEqual(65_536 + 8192);
  });
});
