/**
 * A rebuild under a running server must not place runs in a worker child
 * whose code differs from the server's: every such run failed its first turn
 * with runtime_reconstruction_failed (2026-12-11).
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBuildId, watchWorkerCode } from "./worker-code-freshness.js";

describe("worker code freshness", () => {
  it("is current until the worker entry is rewritten, then stays stale", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-worker-code-"));
    const entry = join(dir, "process-worker-entry.js");
    writeFileSync(entry, "export {};\n");
    utimesSync(entry, new Date(1_000_000), new Date(1_000_000));
    const code = watchWorkerCode(entry);
    expect(code.current()).toBe(true);
    writeFileSync(entry, "export {};\n"); // what a rebuild does: same bytes, new file
    expect(code.current()).toBe(false);
    expect(code.current()).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it("changes nothing when there is no entry to compare", () => {
    expect(watchWorkerCode(join(tmpdir(), "no-such-entry.js")).current()).toBe(true);
  });

  it("trusts a build id only when it is as new as the code beside it", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-build-id-"));
    const id = join(dir, ".build-id");
    const code = join(dir, "process-worker-entry.js");
    writeFileSync(id, "abc\n");
    writeFileSync(code, "export {};\n");
    utimesSync(code, new Date(1_000_000), new Date(1_000_000));
    utimesSync(id, new Date(2_000_000), new Date(2_000_000));
    expect(readBuildId(id, code)).toBe("abc");
    // tsc ran again without the bundle step: the id names an earlier build.
    utimesSync(code, new Date(3_000_000), new Date(3_000_000));
    expect(readBuildId(id, code)).toBeNull();
    expect(readBuildId(join(dir, "missing"), code)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});
