import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { unionMerge } from "./mirror.js";
import { mergeNote, readNoteBase } from "./note-merge.js";
import { pullMemoryDir } from "./pull-files/pull-memory.js";
import { copyToSync } from "./push-files.js";
import { DEFAULT_CONFIG, type SyncConfig } from "./constants.js";

const merge = (note: string, base: string | null, local: string, remote: string): string =>
  mergeNote({ note, base, local, remote, unionFallback: unionMerge });

describe("mergeNote", () => {
  const base = "# About Me\n- Name: Peter\n- Location: McKinney, TX\n## Projects\n- Scan Progress";

  it("keeps a line this machine deleted deleted (the union brought it back)", () => {
    const local = "# About Me\n- Name: Peter\n## Projects\n- Scan Progress";
    expect(merge("USER.md", base, local, base)).toBe(local);
  });

  it("removes a line the other machine deleted", () => {
    const remote = "# About Me\n- Name: Peter\n## Projects\n- Scan Progress";
    expect(merge("USER.md", base, base, remote)).toBe(remote);
  });

  it("replaces a changed field instead of keeping both values", () => {
    const remote = base.replace("- Name: Peter", "- Name: Pedro C. Manrique Jr. (goes by Peter)");
    const local = base + "\n- Merchhelm";
    expect(merge("USER.md", base, local, remote))
      .toBe("# About Me\n- Name: Pedro C. Manrique Jr. (goes by Peter)\n- Location: McKinney, TX\n## Projects\n- Scan Progress\n- Merchhelm");
  });

  it("puts the other machine's new line under its own heading, not at the end", () => {
    const remote = base.replace("- Location: McKinney, TX", "- Location: McKinney, TX\n- Pronouns: he/him");
    const local = base + "\n- Merchhelm";
    const merged = merge("USER.md", base, local, remote).split("\n");
    expect(merged.indexOf("- Pronouns: he/him")).toBe(merged.indexOf("- Location: McKinney, TX") + 1);
    expect(merged.at(-1)).toBe("- Merchhelm");
  });

  it("keeps this machine's value when both machines set the same profile field", () => {
    const local = base.replace("- Name: Peter", "- Name: Peter M.");
    const remote = base.replace("- Name: Peter", "- Name: Pierre");
    const merged = merge("USER.md", base, local, remote);
    expect(merged).toContain("- Name: Peter M.");
    expect(merged).not.toContain("Pierre");
  });

  it("keeps both of a repeated label in a note that is not a profile", () => {
    const local = base + "\n- Note: one";
    const remote = base + "\n- Note: two";
    const merged = merge("ideas.md", base, local, remote);
    expect(merged).toContain("- Note: one");
    expect(merged).toContain("- Note: two");
  });

  it("falls back to the union with no base, dropping nothing", () => {
    expect(merge("USER.md", null, "- a\n- b", "- a\n- c")).toBe("- a\n- b\n- c\n");
  });
});

describe("push then pull keeps a profile edit (sync seam)", () => {
  let dataDir: string;
  let syncDir: string;
  // Workspace and protocol sync off: those branches resolve the real workspace.
  const config: SyncConfig = { ...DEFAULT_CONFIG, syncWorkspace: false, syncProtocols: false, syncSessions: false };

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "lax-note-merge-data-"));
    syncDir = mkdtempSync(join(tmpdir(), "lax-note-merge-sync-"));
    mkdirSync(join(dataDir, "memory"), { recursive: true });
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(syncDir, { recursive: true, force: true });
  });

  const local = (): string => readFileSync(join(dataDir, "memory", "USER.md"), "utf-8");

  it("a trimmed profile stays trimmed, and the other machine's later edit still arrives", async () => {
    const bloated = "# About Me\n- Name: Peter\n- Name: Pierre\n- Location: McKinney, TX\n";
    writeFileSync(join(dataDir, "memory", "USER.md"), bloated);
    await copyToSync(dataDir, syncDir, config);
    expect(readNoteBase(dataDir, "USER.md")).toBe(bloated);

    // Trimmed here; the repo still holds the pushed copy.
    writeFileSync(join(dataDir, "memory", "USER.md"), "# About Me\n- Name: Peter\n- Location: McKinney, TX\n");
    pullMemoryDir(dataDir, syncDir);
    expect(local()).not.toContain("Pierre");

    // The other machine (same base) adds a field and pushes.
    writeFileSync(join(syncDir, "memory", "USER.md"), bloated + "- Pronouns: he/him\n");
    pullMemoryDir(dataDir, syncDir);
    expect(local()).toContain("- Pronouns: he/him");
    expect(local()).not.toContain("Pierre");
  });
});
