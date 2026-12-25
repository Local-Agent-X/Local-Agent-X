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
import { scanForSecrets } from "../security/secrets/index.js";
import { execGitSync } from "../git-safety.js";

/** Per-file scan budget — skip pathological large additions (e.g. a vendored
 *  blob or generated lockfile) rather than choke the gate. */
const MAX_FILE_SCAN_BYTES = 512 * 1024;

export interface ExfilHit {
  file: string;
  /** Distinct secret-pattern names matched in this file's added content. */
  patterns: string[];
}

export interface ExfilScanResult {
  clean: boolean;
  hits: ExfilHit[];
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
    const result = scanForSecrets(text);
    if (!result.clean) {
      const patterns = [...new Set(result.matches.map(m => m.pattern))];
      hits.push({ file, patterns });
    }
  }
  return { clean: hits.length === 0, hits };
}

// The worktree's config and .gitattributes are the child's to write, so no
// read here may start an fsmonitor hook, an external diff driver or a textconv
// filter on the host. Each would also replace the very text being scanned.
const DIFF = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];

function git(cwd: string, args: string[]): string {
  try {
    return execGitSync(["-c", "core.fsmonitor=false", ...args], {
      cwd,
      encoding: "utf-8",
      timeout: 30_000,
      windowsHide: true,
      env: process.env,
    }).toString();
  } catch {
    return "";
  }
}

/**
 * Parse a unified `git diff` into per-file added-line text. Added lines
 * start with a single "+" (the "+++ b/path" header is excluded). Returns a
 * map of path → concatenated added lines.
 */
function parseAddedLines(diff: string): Map<string, string> {
  const byFile = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      // "+++ b/src/foo.ts" → "src/foo.ts"; "+++ /dev/null" on deletes.
      const path = line.slice(4).replace(/^b\//, "").trim();
      current = path === "/dev/null" ? null : path;
      if (current && !byFile.has(current)) byFile.set(current, []);
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (current && line.startsWith("+") && !line.startsWith("+++")) {
      byFile.get(current)!.push(line.slice(1));
    }
  }
  const out = new Map<string, string>();
  for (const [file, lines] of byFile) out.set(file, lines.join("\n"));
  return out;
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
export function collectAddedContent(worktreePath: string, baseSha?: string): AddedContent[] {
  const byFile = new Map<string, string[]>();
  const addDiff = (diff: string): void => {
    if (!diff) return;
    for (const [file, text] of parseAddedLines(diff)) {
      if (!text) continue;
      const acc = byFile.get(file);
      if (acc) acc.push(text);
      else byFile.set(file, [text]);
    }
  };

  // Committed additions this worktree introduced (fork point → HEAD).
  if (baseSha) addDiff(git(worktreePath, [...DIFF, `${baseSha}...HEAD`]));
  // Uncommitted tracked modifications (vs HEAD).
  addDiff(git(worktreePath, [...DIFF, "HEAD"]));

  const items: AddedContent[] = [];
  for (const [file, texts] of byFile) items.push({ file, text: texts.join("\n") });

  // Untracked new files — full content (capped). NUL-separated: the line form
  // quotes a non-ASCII name, and the file by that name is not there to read.
  const untracked = git(worktreePath, ["ls-files", "-z", "--others", "--exclude-standard"])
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

  return items;
}

/** Scan everything the subprocess added to the worktree for staged secrets.
 *  Pass `baseSha` (the merge base) to include committed additions, not just
 *  the uncommitted working-tree diff. */
export function scanWorktreeForStagedSecrets(worktreePath: string, baseSha?: string): ExfilScanResult {
  return findSecretsInAddedContent(collectAddedContent(worktreePath, baseSha));
}
