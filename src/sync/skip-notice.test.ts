// A path sync must skip is logged once, not on every cycle: one benchmark's transcripts
// logged 121 error lines a cycle, 11,442 in a day (2026-12-13).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { mirrorDir } from "./mirror.js";
import { resetSkipNoticesForTests } from "./skip-notice.js";

describe("what sync skips is said once", () => {
  let root = "";
  afterEach(() => {
    vi.restoreAllMocks();
    resetSkipNoticesForTests();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("logs a folder of too-long paths once, as one line, and again only when it changes", async () => {
    root = mkdtempSync(join(tmpdir(), "lax-skip-"));
    const src = join(root, "src");
    const deep = join(src, "x".repeat(120));
    mkdirSync(deep, { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(deep, `${"t".repeat(130)}-${i}.md`), "too deep for git");
    const warns = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const skipped = (): string[] => warns.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("git-safe limit"));

    await mirrorDir(src, join(root, "dest"), true);
    expect(skipped()).toHaveLength(1);
    expect(skipped()[0]).toContain("skipping 5 entries");

    await mirrorDir(src, join(root, "dest"), true);
    expect(skipped()).toHaveLength(1);

    writeFileSync(join(deep, `${"t".repeat(130)}-5.md`), "one more");
    await mirrorDir(src, join(root, "dest"), true);
    expect(skipped()).toHaveLength(2);
    expect(skipped()[1]).toContain("skipping 6 entries");
  });
});
