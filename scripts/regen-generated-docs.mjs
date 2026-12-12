#!/usr/bin/env node
/**
 * Regenerate the docs that are generated from source but committed to the repo.
 *
 * WHY THIS EXISTS: `npm run build` byte-compares docs/codebase-map.md against
 * freshly generated content, and the rolling updater runs `npm run build` on
 * every candidate. So a push that adds a source file without regenerating the
 * map produces a commit that cannot build — and before CI gated publication,
 * that rejected the update on every installed machine at once. The generators
 * are fast and deterministic; nothing is gained by making a human remember to
 * run them.
 *
 * Two modes:
 *   (default)  regenerate and `git add` anything that changed — what the
 *              pre-commit hook runs, so a commit can't be born stale.
 *   --check    regenerate and FAIL if the tree changed — what CI runs.
 *   --list     print each generated doc and its script, and change nothing.
 *
 * The hook path only fires when staged files could actually move a generated
 * doc, so an unrelated commit pays nothing.
 */
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Which docs are generated, and the package.json script that writes each,
// is the repo's `generated-by` attribute in .gitattributes: the one list, read
// here and by the worker-merge resolver (src/agency/worktree-generated-merge.ts),
// which regenerates the same files when parallel branches merge.
//
// What can move them: directory membership, importer counts and size tiers
// (the map), the tool tables (agent-capabilities) — any source file, or
// package.json. A commit that touches neither skips the generators.
const movedBy = (path) => path.startsWith("src/") || path === "package.json";

/** Each tracked file's `generated-by` script, grouped: [{ script, docs }]. */
function declaredGenerators() {
  const tracked = git(["ls-files", "-z"]);
  const fields = execFileSync("git", ["check-attr", "-z", "--stdin", "generated-by"], { cwd: REPO_ROOT, encoding: "utf-8", input: tracked }).split("\0");
  const byScript = new Map();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [doc, , script] = fields.slice(i, i + 3);
    if (script === "unspecified" || script === "set" || script === "unset") continue;
    byScript.set(script, [...(byScript.get(script) ?? []), doc]);
  }
  return [...byScript].map(([script, docs]) => ({ script, docs }));
}

const git = (args) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf-8" });

function stagedPaths() {
  return git(["diff", "--cached", "--name-only"]).split("\n").map((s) => s.trim()).filter(Boolean);
}

function isDirty(doc) {
  // --quiet exits 1 when the path differs; execFileSync throws on non-zero.
  try {
    git(["diff", "--quiet", "--", doc]);
    return false;
  } catch {
    return true;
  }
}

if (process.argv.includes("--list")) {
  // The generated docs and their scripts, as .gitattributes declares them.
  for (const { script, docs } of declaredGenerators()) for (const doc of docs) console.log(`${doc}\t${script}`);
  process.exit(0);
}

const checkMode = process.argv.includes("--check");
const hookMode = process.argv.includes("--staged-only");

const staged = hookMode ? stagedPaths() : null;
const targets = hookMode && !staged.some(movedBy) ? [] : declaredGenerators();

if (targets.length === 0) process.exit(0);

const changed = [];
for (const target of targets) {
  execFileSync("npm", ["run", "--silent", target.script], { cwd: REPO_ROOT, stdio: "pipe", shell: process.platform === "win32" });
  changed.push(...target.docs.filter(isDirty));
}

if (changed.length === 0) {
  if (!hookMode) console.log(`[generated-docs] up to date (${targets.flatMap((t) => t.docs).join(", ")})`);
  process.exit(0);
}

if (checkMode) {
  console.error(`[generated-docs] STALE: ${changed.join(", ")}`);
  console.error("[generated-docs] Run: npm run docs:generated");
  process.exit(1);
}

git(["add", "--", ...changed]);
console.log(`[generated-docs] regenerated and staged: ${changed.join(", ")}`);
