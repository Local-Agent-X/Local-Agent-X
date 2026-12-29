/**
 * Detective tripwire for the self_edit sandbox path.
 *
 * The env scrub (child-env.ts) closes the trivial bulk-credential exfil
 * path. This catches a different vector: a prompt-injected child STAGING a
 * secret into the source tree — writing a credential it scraped into a .ts
 * file so it rides out on the eventual commit/push, or otherwise baking
 * secret-shaped material into the diff it produces.
 *
 * It scans only ADDED content (tracked-file additions + brand-new files) in
 * the worktree against the canonical secret-shape catalog
 * (security/secret-scanner.ts). A hit HOLDs the merge for human review —
 * the same posture as the security diff-scope gate; the branch is preserved
 * so a human can `git diff` it.
 *
 * What it does NOT catch: live network egress from the child's bash (the
 * irreducible residual — see docs/self-edit-hardening.md, M3). This is a
 * staging/output tripwire, not an egress jail.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { secretsWithEffect } from "../security/secrets/index.js";
import { composeGitArgs, execGitSync } from "../git-safety.js";

/** Per-file scan budget — skip pathological large additions (e.g. a vendored
 *  blob or generated lockfile) rather than choke the gate. */
const MAX_FILE_SCAN_BYTES = 512 * 1024;

export interface ExfilHit {
  file: string;
  /** Distinct secret-pattern names matched in this file's added content. */
  patterns: string[];
}

export interface ExfilScanResult {
  /** Everything added was read and none of it looks like a secret. */
  clean: boolean;
  hits: ExfilHit[];
  /** What could not be read, so nothing is known about it: never clean. */
  unread: string[];
}

/** One file's added content, ready to scan. */
export interface AddedContent {
  file: string;
  text: string;
}

/**
 * Pure core: scan a set of (file, added-text) pairs for secret-shaped
 * material. Separated from the git extraction so it's unit-testable without
 * a real worktree.
 */
export function findSecretsInAddedContent(items: AddedContent[]): ExfilScanResult {
  const hits: ExfilHit[] = [];
  for (const { file, text } of items) {
    if (!text) continue;
    const matches = secretsWithEffect(text, "hold:self-edit");
    if (matches.length > 0) {
      const patterns = [...new Set(matches.map(m => m.pattern))];
      hits.push({ file, patterns });
    }
  }
  return { clean: hits.length === 0, hits, unread: [] };
}

// The worktree's config and .gitattributes are the child's to write, so no
// read here may start an fsmonitor hook, an external diff driver or a textconv
// filter on the host. Each would also replace the very text being scanned, and
// a file its attributes call binary would show no text at all without `--text`.
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text"];

/** Room for a big change. One past it is reported as unread. */
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

/** Throws when git cannot answer: "nothing was added" is an answer only git gives. */
function git(cwd: string, args: string[]): string {
  return execGitSync(composeGitArgs(args), {
    cwd, encoding: "utf-8", timeout: 30_000, windowsHide: true, maxBuffer: MAX_DIFF_BYTES,
  });
}

/** The lines a hunk header says follow it: `@@ -a,old +b,new @@`, 1 when left out. */
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * Parse a unified `git diff` into each file's added and removed lines. Each
 * hunk's own line counts say where it ends, so an added line that looks like a
 * header ("++ x" shows as "+++ x") is still content. A file is under its new
 * name, a deleted one under the name it had.
 */
export function parseChangedLines(diff: string): Map<string, { added: string[]; removed: string[] }> {
  const byFile = new Map<string, { added: string[]; removed: string[] }>();
  let current: { added: string[]; removed: string[] } | null = null;
  let oldPath = "";
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("+")) { newLeft--; current?.added.push(line.slice(1)); }
      else if (line.startsWith("-")) { oldLeft--; current?.removed.push(line.slice(1)); }
      else if (!line.startsWith("\\")) { oldLeft--; newLeft--; } // "\ No newline at end of file" counts as no line
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) { oldLeft = Number(hunk[1] ?? 1); newLeft = Number(hunk[2] ?? 1); continue; }
    if (line.startsWith("--- ")) oldPath = line.slice(4).replace(/^a\//, "").trim();
    if (line.startsWith("+++ ")) {
      // "+++ b/src/foo.ts" → "src/foo.ts"; "+++ /dev/null" on deletes.
      const newPath = line.slice(4).replace(/^b\//, "").trim();
      const path = newPath === "/dev/null" ? oldPath : newPath;
      current = byFile.get(path) ?? { added: [], removed: [] };
      byFile.set(path, current);
    }
  }
  return byFile;
}

/**
 * Collect added content from a worktree: additions this worktree introduced
 * plus the full content of new untracked files.
 *
 * When `baseSha` is given, the committed delta (`baseSha...HEAD`) is scanned
 * too — without it the scan sees only the diff-vs-HEAD (uncommitted) changes,
 * so a prompt-injected surgeon that COMMITS the staged secret and leaves the
 * tree clean would evade the tripwire while the commit still merges to main.
 */
export function collectAddedContent(worktreePath: string, baseSha?: string): { items: AddedContent[]; unread: string[] } {
  const unread: string[] = [];
  const read = (what: string, args: string[]): string => {
    try { return git(worktreePath, args); }
    catch (e) { unread.push(`${what} (${(e as Error).message.split("\n")[0].slice(0, 200)})`); return ""; }
  };
  const byFile = new Map<string, string[]>();
  const addDiff = (diff: string): void => {
    if (!diff) return;
    for (const [file, { added }] of parseChangedLines(diff)) {
      const text = added.join("\n");
      if (!text) continue;
      const acc = byFile.get(file);
      if (acc) acc.push(text);
      else byFile.set(file, [text]);
    }
  };

  // Committed additions this worktree introduced (fork point → HEAD).
  if (baseSha) addDiff(read("its commits", [...DIFF, `${baseSha}...HEAD`]));
  // Uncommitted tracked modifications (vs HEAD).
  addDiff(read("its uncommitted changes", [...DIFF, "HEAD"]));

  const items: AddedContent[] = [];
  for (const [file, texts] of byFile) items.push({ file, text: texts.join("\n") });

  // Untracked new files — full content (capped). NUL-separated: the line form
  // quotes a non-ASCII name, and the file by that name is not there to read.
  const untracked = read("its new files", ["ls-files", "-z", "--others", "--exclude-standard"])
    .split("\0")
    .filter(Boolean);
  for (const rel of untracked) {
    const abs = join(worktreePath, rel);
    try {
      if (statSync(abs).size > MAX_FILE_SCAN_BYTES) continue;
      items.push({ file: rel, text: readFileSync(abs, "utf-8") });
    } catch {
      /* unreadable / vanished — skip */
    }
  }

  return { items, unread };
}

/** Scan everything the subprocess added to the worktree for staged secrets.
 *  Pass `baseSha` (the merge base) to include committed additions, not just
 *  the uncommitted working-tree diff. */
export function scanWorktreeForStagedSecrets(worktreePath: string, baseSha?: string): ExfilScanResult {
  const { items, unread } = collectAddedContent(worktreePath, baseSha);
  const { hits } = findSecretsInAddedContent(items);
  return { clean: hits.length === 0 && unread.length === 0, hits, unread };
}
