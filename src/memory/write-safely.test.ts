/**
 * Overwrite history: every content-changing overwrite through the memory
 * write gate snapshots the previous version into a sibling .history/ dir.
 * That dir is the undo layer for ~/.lax/memory — atomic writes protect
 * against crashes, snapshots protect against bad content.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeMemorySafely as rawWriteMemorySafely, MemoryWriteBlocked, MAX_PROFILE_CHARS, type MemoryWriteParams } from "./write-safely.js";
import { createInternalMemoryContext } from "./promotion-gate.js";

const writeMemorySafely = (params: MemoryWriteParams) => rawWriteMemorySafely({
  ...params,
  promotion: createInternalMemoryContext(params.content, params.target, "test-write"),
});
const DURABLE_PROMOTION = undefined;

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-history-"));
});

afterEach(() => {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

function historyFiles(): string[] {
  const dir = join(tempDir, ".history");
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

describe("writeMemorySafely overwrite history", () => {
  it("snapshots the previous version before overwriting", () => {
    const target = join(tempDir, "USER.md");
    writeFileSync(target, "# About Me\nName: Alex\n", "utf-8");

    writeMemorySafely({ content: "# About Me\nName: Alex\nRole: builder\n", source: "tool", target, promotion: DURABLE_PROMOTION });

    const snaps = historyFiles();
    expect(snaps).toHaveLength(1);
    expect(readFileSync(join(tempDir, ".history", snaps[0]), "utf-8")).toBe("# About Me\nName: Alex\n");
    expect(readFileSync(target, "utf-8")).toContain("Role: builder");
  });

  it("does not snapshot a brand-new file or an unchanged write", () => {
    const target = join(tempDir, "HEART.md");
    writeMemorySafely({ content: "calm and direct\n", source: "tool", target, promotion: DURABLE_PROMOTION });
    expect(historyFiles()).toHaveLength(0);

    writeMemorySafely({ content: "calm and direct\n", source: "tool", target, promotion: DURABLE_PROMOTION });
    expect(historyFiles()).toHaveLength(0);
  });

  it("does not snapshot on append", () => {
    const target = join(tempDir, "2026-06-10.md");
    writeFileSync(target, "first line\n", "utf-8");
    writeMemorySafely({ content: "second line\n", source: "tool", target, mode: "append", promotion: DURABLE_PROMOTION });
    expect(historyFiles()).toHaveLength(0);
    expect(readFileSync(target, "utf-8")).toContain("second line");
  });

  it("prunes history to the retention cap", () => {
    const target = join(tempDir, "USER.md");
    writeFileSync(target, "version 0\n", "utf-8");
    for (let i = 1; i <= 25; i++) {
      writeMemorySafely({ content: `version ${i}\n`, source: "tool", target, promotion: DURABLE_PROMOTION });
    }
    expect(historyFiles().length).toBeLessThanOrEqual(20);
  });
});

describe("writeMemorySafely history keeps the newest copies", () => {
  const START = Date.UTC(2026, 0, 1);
  const STEP_MS = 1_000;

  beforeEach(() => {
    // Pruning deletes files: only ever inside this test's own temp folder.
    expect(resolve(dirname(tempDir))).toBe(resolve(tmpdir()));
    // Copies are named by the clock, so each write gets its own instant.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Write `version <from>` … `version <to>` of a file, one clock step apart. */
  function writeVersions(file: string, from: number, to: number): void {
    for (let i = from; i <= to; i++) {
      vi.setSystemTime(Date.now() + STEP_MS);
      writeMemorySafely({ content: `version ${i}`, source: "tool", target: join(tempDir, file), promotion: DURABLE_PROMOTION });
    }
  }

  /** What the user could get back for a file, oldest copy first. */
  function recoverable(file: string): string[] {
    return historyFiles()
      .filter((f) => f.startsWith(`${file}.`))
      .map((f) => readFileSync(join(tempDir, ".history", f), "utf-8"));
  }

  function versions(from: number, to: number): string[] {
    return Array.from({ length: to - from + 1 }, (_, i) => `version ${from + i}`);
  }

  it("keeps the 20 most recent previous versions and drops the oldest", () => {
    writeVersions("USER.md", 1, 26);

    expect(readFileSync(join(tempDir, "USER.md"), "utf-8")).toBe("version 26");
    expect(recoverable("USER.md")).toEqual(versions(6, 25));
  });

  it("moves the window up by one on the next overwrite", () => {
    writeVersions("USER.md", 1, 26);
    writeVersions("USER.md", 27, 27);

    expect(recoverable("USER.md")).toEqual(versions(7, 26));
  });

  it("neither counts nor deletes the copies of another file", () => {
    // USER.mdx shares every character of USER.md's name.
    writeVersions("IDENTITY.md", 1, 4);
    writeVersions("USER.mdx", 1, 4);
    writeVersions("USER.md", 1, 26);

    expect(recoverable("IDENTITY.md")).toEqual(versions(1, 3));
    expect(recoverable("USER.mdx")).toEqual(versions(1, 3));
    expect(recoverable("USER.md")).toEqual(versions(6, 25));
  });
});

describe("writeMemorySafely profile bound (every writer, at the gate)", () => {
  it("does not strip profile lines under the cap — no lossy transform at the gate", () => {
    const target = join(tempDir, "USER.md");
    // Mix of non-bullet lines (which dedupeProfileMarkdown drops) and a bullet.
    writeMemorySafely({ content: "# About Me\nName: Alex\nRole: builder\n- Likes: pizza\n", source: "auto-extract", target, promotion: DURABLE_PROMOTION });
    const out = readFileSync(target, "utf-8");
    expect(out).toContain("Name: Alex");
    expect(out).toContain("Role: builder");
    expect(out).toContain("- Likes: pizza");
  });

  it("blocks a profile write over the cap (surfaces, writes nothing)", () => {
    const target = join(tempDir, "USER.md");
    const huge = "# User Profile\n- bio: " + "word ".repeat(MAX_PROFILE_CHARS) + "\n";
    expect(() => writeMemorySafely({ content: huge, source: "tool", target, promotion: DURABLE_PROMOTION })).toThrow(MemoryWriteBlocked);
    expect(existsSync(target)).toBe(false);
  });

  it("applies to IDENTITY.md and HEART.md too (all profile files)", () => {
    for (const name of ["IDENTITY.md", "HEART.md"]) {
      const target = join(tempDir, name);
      const huge = "# x\n- bio: " + "word ".repeat(MAX_PROFILE_CHARS) + "\n";
      expect(() => writeMemorySafely({ content: huge, source: "tool", target, promotion: DURABLE_PROMOTION })).toThrow(MemoryWriteBlocked);
    }
  });

  it("does NOT cap a non-profile file (daily logs, saved notes)", () => {
    const target = join(tempDir, "notes.md");
    const big = "line\n".repeat(MAX_PROFILE_CHARS); // well over the profile cap
    expect(() => writeMemorySafely({ content: big, source: "tool", target, promotion: DURABLE_PROMOTION })).not.toThrow();
    expect(existsSync(target)).toBe(true);
  });
});
