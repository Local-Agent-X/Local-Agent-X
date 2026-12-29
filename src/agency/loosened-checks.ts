/**
 * What a change did to the project's own checks, read from git: a check's
 * config changed or deleted, more comments that suppress a check, a ratchet
 * entry raised or added. Work can pass by weakening the rule it broke, and
 * nothing said so to whoever read that it passed.
 *
 * Facts, never a verdict: each says what the diff shows and no more ("was
 * changed" where the direction cannot be proven), nothing here reads what a
 * worker said, and what cannot be told is left out. A config, a ratchet or a
 * section that is new is not reported: it adds a check, or adopts one. The
 * whole changed-file list is read, not the review's diff, which leaves out
 * lockfiles and generated files.
 *
 * Read by the code worker's merge (merge-review.ts), a build's chunk review
 * (auto-build/chunk-review/) and self-edit (self-edit/sandbox.ts).
 */
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { composeGitArgs, execGit } from "../git-safety.js";
import { createLogger } from "../logger.js";
import { mergeBase } from "../publish-review/git-queries.js";
import { parseChangedLines } from "../self-edit/exfil-scan.js";
import { committedFiles, uncommittedFiles } from "./changed-files.js";
import { checkConfigKind, isProjectsOwn } from "./check-config-paths.js";
import { checkSectionsIn, typeCheckLoosenings } from "./check-config-contents.js";
import { SUPPRESSION_EXTENSIONS, suppressionFacts, type LineChange } from "./check-suppressions.js";
import { raisedRatchetEntries } from "./ratchet-merge.js";
import { ratchetsOf } from "./worktree-generated-merge.js";

const logger = createLogger("agency.loosened-checks");

/** The ratchets the structure kit drops into a project, marked `ratchet` there or not. */
const KIT_RATCHET = /(?:^|\/)\.(?:code-size-ratchet|canonical-drift)$/;
/** An untracked file larger than this is not read for suppressions. */
const MAX_UNTRACKED_BYTES = 1024 * 1024;
const MAX_DIFF_BYTES = 64 * 1024 * 1024;
const RATCHET_ENTRIES_NAMED = 5;
/** Kept short enough to stand in a report and in a review's evidence whole. */
const MAX_FACTS = 8;
const MAX_FACT_CHARS = 300;

/**
 * The facts of everything `checkout` changed since it left `base` (a branch or
 * a commit): committed, uncommitted and untracked. Never throws: a part git
 * cannot answer is logged and says nothing.
 */
export async function loosenedCheckFacts(checkout: string, base: string): Promise<string[]> {
  try {
    const root = (await execGit(composeGitArgs(["rev-parse", "--show-toplevel"]), { cwd: checkout })).trim();
    const since = await mergeBase(root, base, "HEAD") ?? base;
    const untracked = (await uncommittedFiles(root)).filter((f) => f.status === "??").map((f) => f.path);
    const changed = [...new Set([...await committedFiles(root, since), ...untracked])].filter(isProjectsOwn).sort();
    const parts = await Promise.all([
      configFacts(root, since, changed),
      ratchetFacts(root, since, changed),
      changedLines(root, since, untracked).then(suppressionFacts),
    ].map((part) => part.catch(unread)));
    return parts.flat().map((fact) => fact.replace(/\s+/g, " ")).map((fact) => (fact.length > MAX_FACT_CHARS ? `${fact.slice(0, MAX_FACT_CHARS - 1)}…` : fact));
  } catch (e) {
    return unread(e as Error);
  }
}

function unread(e: Error): string[] {
  logger.warn(`[loosened-checks] not read: ${e.message.split("\n")[0].slice(0, 200)}`);
  return [];
}

/** A file at the change's start and as it is now, null where it is not there. */
async function bothSides(root: string, since: string, path: string): Promise<{ before: string | null; after: string | null }> {
  const text = (read: Promise<string>): Promise<string | null> => read.then((t) => t.replace(/\r\n/g, "\n"), () => null);
  return {
    before: await text(execGit(composeGitArgs(["show", "--no-ext-diff", "--no-textconv", `${since}:${path}`]), { cwd: root })),
    after: await text(readFile(join(root, path), "utf-8")),
  };
}

async function configFacts(root: string, since: string, changed: readonly string[]): Promise<string[]> {
  const facts: string[] = [];
  for (const path of changed) {
    const kind = checkConfigKind(path);
    if (!kind && !checkSectionsIn(path, "{}")) continue;
    const { before, after } = await bothSides(root, since, path);
    if (before === null || before === after) continue;
    if (!kind) facts.push(...sectionFacts(path, before, after ?? "{}"));
    else if (after === null) facts.push(`${path}, ${kind}, was deleted`);
    else {
      const proven = /(?:^|\/)[jt]sconfig[^/]*\.json$/i.test(path) ? await typeCheckLoosenings(before, after) : [];
      facts.push(`${path}, ${kind}, was changed${proven.length ? `: ${proven.join(", ")}` : ""}`);
    }
  }
  return facts;
}

function sectionFacts(path: string, before: string, after: string): string[] {
  const now = checkSectionsIn(path, after);
  if (!now) return [];
  return [...checkSectionsIn(path, before) ?? []]
    .filter(([name, text]) => now.get(name) !== text)
    .map(([name]) => `${path}: its ${name} settings were ${now.has(name) ? "changed" : "removed"}`);
}

async function ratchetFacts(root: string, since: string, changed: string[]): Promise<string[]> {
  // A git too old to read attributes from a commit still has the kit's two by name.
  const marked = await ratchetsOf(root, since, changed).catch(() => new Set<string>());
  const facts: string[] = [];
  for (const path of changed.filter((p) => marked.has(p) || KIT_RATCHET.test(p))) {
    const { before, after } = await bothSides(root, since, path);
    if (before === null || after === null) continue;
    const raised = raisedRatchetEntries(before, after);
    const rest = raised.length - RATCHET_ENTRIES_NAMED;
    if (raised.length) facts.push(`${path}, a list that may only shrink: ${raised.slice(0, RATCHET_ENTRIES_NAMED).join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`);
  }
  return facts;
}

async function changedLines(root: string, since: string, untracked: readonly string[]): Promise<Map<string, LineChange>> {
  // `--text` and no drivers: the checkout's attributes are the worker's to write.
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--no-renames", "--unified=0", "--src-prefix=a/", "--dst-prefix=b/",
    since, "--", ...SUPPRESSION_EXTENSIONS.map((e) => `:(glob,icase)**/*.${e}`)];
  const lines: Map<string, LineChange> = parseChangedLines(await execGit(composeGitArgs(args), { cwd: root, maxBuffer: MAX_DIFF_BYTES }));
  for (const path of untracked) {
    if (!isProjectsOwn(path) || !SUPPRESSION_EXTENSIONS.includes(path.split(".").pop()!.toLowerCase())) continue;
    const file = join(root, path);
    const text = await stat(file).then((s) => (s.size > MAX_UNTRACKED_BYTES ? "" : readFile(file, "utf-8"))).catch(() => "");
    lines.set(path, { added: text.split(/\r?\n/), removed: lines.get(path)?.removed ?? [] });
  }
  return lines;
}

const shown = (facts: readonly string[]): string[] =>
  (facts.length > MAX_FACTS ? [...facts.slice(0, MAX_FACTS), `and ${facts.length - MAX_FACTS} more of the kind`] : [...facts]);

/** The facts as a line of a run's report; "" when there are none. */
export function loosenedChecksNote(facts: readonly string[]): string {
  return facts.length ? `[The project's own checks, read from this work's diff: ${shown(facts).join("; ")}. Stated for you to weigh.]\n\n` : "";
}

/** The facts as a section a reviewing model reads; "" when there are none. */
export function loosenedChecksSection(facts: readonly string[]): string {
  return facts.length
    ? `THE PROJECT'S OWN CHECKS (read from the whole diff by the harness, not said by the agent; a fact, not a finding):\n${shown(facts).map((f) => `- ${f}`).join("\n")}\n\n`
    : "";
}
