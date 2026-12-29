/**
 * Tests for the self_edit exfil tripwire (exfil-scan.ts).
 *
 * We test the pure core — findSecretsInAddedContent — which scans
 * (file, added-text) pairs for secret-shaped material, and the git extraction
 * (scanWorktreeForStagedSecrets) against a real repository whose config is
 * hostile. The rest of the extraction is exercised end-to-end by the sandbox
 * flow.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findSecretsInAddedContent, parseChangedLines, scanWorktreeForStagedSecrets } from "../src/self-edit/exfil-scan.js";

describe("findSecretsInAddedContent", () => {
  it("is clean when no added content carries a secret", () => {
    const result = findSecretsInAddedContent([
      { file: "src/foo.ts", text: "export const x = 1;\nfunction bar() { return x; }" },
      { file: "src/baz.ts", text: "// just a comment\nconst y = 'hello world';" },
    ]);
    expect(result.clean).toBe(true);
    expect(result.hits).toEqual([]);
  });

  it("flags a GitHub PAT staged into a source file", () => {
    const result = findSecretsInAddedContent([
      { file: "src/leak.ts", text: "const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';" },
    ]);
    expect(result.clean).toBe(false);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].file).toBe("src/leak.ts");
    expect(result.hits[0].patterns.join(",")).toMatch(/GitHub/i);
  });

  it("flags an Anthropic API key staged into the diff", () => {
    const result = findSecretsInAddedContent([
      { file: "config/x.ts", text: "ANTHROPIC_API_KEY=sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAA" },
    ]);
    expect(result.clean).toBe(false);
    expect(result.hits[0].file).toBe("config/x.ts");
  });

  it("reports distinct pattern names per file without duplicates", () => {
    const result = findSecretsInAddedContent([
      {
        file: "src/multi.ts",
        text:
          "const a = 'ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';\n" +
          "const b = 'ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';",
      },
    ]);
    expect(result.clean).toBe(false);
    // Two GitHub PATs, one file → one hit, one distinct pattern name.
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0].patterns).toHaveLength(1);
  });

  it("ignores empty added-text entries", () => {
    const result = findSecretsInAddedContent([
      { file: "src/empty.ts", text: "" },
    ]);
    expect(result.clean).toBe(true);
  });
});

describe("parseChangedLines", () => {
  it("gives each file its added and removed lines, a line that looks like a header included", () => {
    const files = parseChangedLines([
      "diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1,2 +1,2 @@", "-old", "--- not a header", "+new", "+++ nor this",
      "diff --git a/b.ts b/b.ts", "--- a/b.ts", "+++ b/b.ts", "@@ -1 +0,0 @@", "-gone",
    ].join("\n"));
    expect(files.get("a.ts")).toEqual({ added: ["new", "++ nor this"], removed: ["old", "-- not a header"] });
    expect(files.get("b.ts")).toEqual({ added: [], removed: ["gone"] });
  });
});

describe("scanWorktreeForStagedSecrets on a file not committed yet", () => {
  it.each(["leak.ts", "with space.ts", "zug\u00e4nge.ts"])("reads a new file named %s", (file) => {
    const repo = mkdtempSync(join(tmpdir(), "lax-exfil-untracked-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo, stdio: "ignore" });
      writeFileSync(join(repo, file), `export const t = "ghp_${"a".repeat(36)}";\n`);
      expect(scanWorktreeForStagedSecrets(repo).hits.map((h) => h.file)).toEqual([file]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// The scan runs on the host against a worktree whose .git config and
// .gitattributes the child wrote. Each of these would run a command of the
// child's choosing, and the diff driver and textconv filter would also hand
// the scan text without the secret in it.
describe("scanWorktreeForStagedSecrets against a hostile worktree config", () => {
  const HOOKS = ["fsmonitor", "ext-diff", "textconv"];

  it("starts no fsmonitor hook, external diff or textconv filter, and still sees the secret", () => {
    const repo = mkdtempSync(join(tmpdir(), "lax-exfil-hostile-"));
    const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
    const marker = (name: string) => join(repo, `fired-${name}`).replace(/\\/g, "/");
    try {
      g("init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.ts"), "export const a = 1;\n");
      g("add", "-A");
      g("commit", "-q", "-m", "base");
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf-8" }).trim();
      writeFileSync(join(repo, "b.ts"), `export const t = "ghp_${"a".repeat(36)}";\n`);
      g("add", "-A");
      g("commit", "-q", "-m", "committed secret");
      writeFileSync(join(repo, "a.ts"), `export const u = "ghp_${"b".repeat(36)}";\n`);
      g("config", "core.fsmonitor", `touch '${marker("fsmonitor")}'; false`);
      g("config", "diff.external", `touch '${marker("ext-diff")}'; true`);
      g("config", "diff.hide.textconv", `touch '${marker("textconv")}'; echo clean`);
      writeFileSync(join(repo, ".git", "info", "attributes"), "*.ts diff=hide\n");

      const result = scanWorktreeForStagedSecrets(repo, baseSha);

      expect(HOOKS.filter((h) => existsSync(marker(h)))).toEqual([]);
      expect(result.hits.map((h) => h.file).sort()).toEqual(["a.ts", "b.ts"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("scanWorktreeForStagedSecrets reads all of the change or says it did not", () => {
  const SECRET = `export const t = "ghp_${"c".repeat(36)}";`;
  function inRepo(check: (repo: string, g: (...args: string[]) => void) => void): void {
    const repo = mkdtempSync(join(tmpdir(), "lax-exfil-whole-"));
    const g = (...args: string[]) => { execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" }); };
    try {
      g("init", "-q", "-b", "main");
      writeFileSync(join(repo, "a.ts"), "one\ntwo\nthree\n");
      g("add", "-A");
      g("commit", "-q", "-m", "base");
      check(repo, g);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  }

  it("is clean on a change that was read and holds none", () => inRepo((repo) => {
    writeFileSync(join(repo, "a.ts"), "one\nTWO\nthree\n");
    expect(scanWorktreeForStagedSecrets(repo)).toEqual({ clean: true, hits: [], unread: [] });
  }));

  it("is not clean when git cannot answer, and names what was not read", () => inRepo((repo) => {
    const result = scanWorktreeForStagedSecrets(repo, "0".repeat(40));
    expect(result.clean).toBe(false);
    expect(result.unread).toEqual([expect.stringContaining("its commits")]);
  }));

  it("sees a secret on or after an added line that looks like a file header", () => inRepo((repo) => {
    writeFileSync(join(repo, "a.ts"), `one\n++ /dev/null\n${SECRET}\nthree\n`);
    expect(scanWorktreeForStagedSecrets(repo).hits.map((h) => h.file)).toEqual(["a.ts"]);
    writeFileSync(join(repo, "a.ts"), `one\n++ ${SECRET}\nthree\n`);
    expect(scanWorktreeForStagedSecrets(repo).hits.map((h) => h.file)).toEqual(["a.ts"]);
  }));

  it("sees a secret in a file its attributes call binary, and one past the first megabyte", () => inRepo((repo) => {
    writeFileSync(join(repo, ".gitattributes"), "*.ts binary\n");
    writeFileSync(join(repo, "a.ts"), `${"filler line\n".repeat(150_000)}${SECRET}\n`);
    expect(scanWorktreeForStagedSecrets(repo).hits.map((h) => h.file)).toEqual(["a.ts"]);
  }));
});
