import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockRanges } from "./table-lock-holder.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe("lockRanges", () => {
  it("locks a range of a real file through the OS, at an offset that is not aligned", () => {
    // Small enough for an unprivileged mlock on Linux (RLIMIT_MEMLOCK is
    // usually 8 MB); the offset exercises the rounding to the 64 KiB boundary.
    const dir = mkdtempSync(join(tmpdir(), "table-lock-"));
    dirs.push(dir);
    const file = join(dir, "model.gguf");
    writeFileSync(file, Buffer.alloc(3 * 2 ** 20, 7));
    expect(lockRanges({ path: file, ranges: [{ start: 100_000, bytes: 2 ** 20 }] }).locked).toBe(2 ** 20);
  });

  it("says why when the file is not there", () => {
    expect(() => lockRanges({ path: join(tmpdir(), "no-such-model.gguf"), ranges: [{ start: 0, bytes: 4096 }] })).toThrow(/failed/);
  });
});
