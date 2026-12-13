/**
 * Which of the base's test files the merge gate runs to judge a branch.
 *
 * The base is the reference a branch's run is compared with, and only a
 * difference needs it: a test that passed on the branch needs no word from
 * the base. So the branch's whole suite runs first, and the base then runs
 * only the files where the two can differ:
 *
 *   - a file with a test that failed, was skipped or did not load on the branch;
 *   - a file of the suite's known tests that the branch ran without one of
 *     them, or did not run at all (a test removed, renamed or no longer run);
 *   - a test file the branch changed.
 *
 * Running the base's whole suite for every gate cost each worker's merge a
 * second full run (25 to 30 minutes on LAX's own suite, 2026-12-13), and main
 * moves between workers, so the kept results of one base seldom served the
 * next. The branch's own run stays the whole suite: which tests a change can
 * break is not something the module graph tells (merge-gate.ts).
 *
 * The suite's known tests are the names of its last whole run that showed
 * the base's tests: a whole run of the base, or the run of a branch that then
 * merged, since that run is the base the next branch is cut from. With none
 * kept, the base runs whole, and that run makes the record. A name the
 * record holds and the base no longer has costs one file run on the base and
 * nothing else; a test the base has and the record does not is checked when
 * the branch fails it, skips it, or changes its file.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { logger } from "./worktree-core.js";
import { testFileOf, type TestResults } from "./merge-gate-tests.js";

/** Past this share of the suite's files, and more than one run of files
 *  holds, one whole run of the base is cheaper than the files alone. */
const MOST_FILES_ALONE = 1 / 4;
const FILES_IN_ONE_RUN = 20;

/** Test file → the names of its tests, as a whole run gave them. */
export type KnownTests = Map<string, Set<string>>;

function namesPath(suite: string): string {
  return join(getLaxDir(), "merge-gate", `${suite}-names.json`);
}

/** A run's ids grouped by the test file each names. Ids that name none are left out. */
export function testsByFile(results: Iterable<string>): KnownTests {
  const byFile: KnownTests = new Map();
  for (const id of results) {
    const file = testFileOf(id);
    if (!file) continue;
    const names = byFile.get(file);
    if (names) names.add(id);
    else byFile.set(file, new Set([id]));
  }
  return byFile;
}

/** The suite's known tests, or null when no whole run of them is kept. */
export function knownTests(suite: string): KnownTests | null {
  try {
    const saved = JSON.parse(readFileSync(namesPath(suite), "utf-8")) as Record<string, unknown>;
    const known: KnownTests = new Map();
    for (const [file, names] of Object.entries(saved)) if (Array.isArray(names)) known.set(file, new Set(names.filter((n): n is string => typeof n === "string")));
    return known.size ? known : null;
  } catch { return null; } // none kept yet, or unreadable: the base runs whole and keeps a new one
}

/** Keep `results`, a whole run that shows the base's tests, as the suite's known tests. */
export function noteKnownTests(suite: string, results: TestResults): void {
  const byFile = testsByFile(results.keys());
  if (!byFile.size) return;
  try {
    mkdirSync(join(getLaxDir(), "merge-gate"), { recursive: true });
    writeFileSync(namesPath(suite), JSON.stringify(Object.fromEntries([...byFile].map(([file, names]) => [file, [...names]]))));
  } catch (e) { logger.warn(`[merge-gate] the suite's known tests could not be kept: ${(e as Error).message.split("\n")[0]}`); }
}

/**
 * The base's test files to run for a branch whose whole run gave `branch`,
 * or null for the whole suite: the runner cannot be given files, no known
 * tests are kept, a test that did not pass names no file, or the files are
 * most of the suite. `changed`: the paths the branch changed, relative to
 * the project folder.
 */
export function baseScope(branch: TestResults, known: KnownTests | null, changed: readonly string[], canRunFiles: boolean): string[] | null {
  if (!canRunFiles || !known) return null;
  const scope = new Set<string>();
  for (const [id, outcome] of branch) {
    if (outcome === "passed") continue;
    const file = testFileOf(id);
    if (!file) return null;
    scope.add(file);
  }
  const onBranch = testsByFile(branch.keys());
  for (const [file, names] of known) {
    const now = onBranch.get(file);
    if (!now || [...names].some((name) => !now.has(name))) scope.add(file);
  }
  for (const file of changed) if (onBranch.has(file) || known.has(file)) scope.add(file);
  const most = Math.max(FILES_IN_ONE_RUN, MOST_FILES_ALONE * Math.max(known.size, onBranch.size));
  return scope.size > most ? null : [...scope];
}
