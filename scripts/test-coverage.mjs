// Every unit test once, in two runs: with coverage, and, for the tests that
// measure time, without it (`npm run test:coverage`, the Linux CI lane).
//
// Recording coverage slows some code about tenfold. A test that holds work to a
// time limit, its own or the app's, then fails on a slow runner with nothing
// wrong: two pushes on 2027-01-01 went red this way, each in other files. So
// which files those are is read from the files, not listed.
// One taken for a timed test that is none costs nothing but its coverage.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fg from "fast-glob";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Does a test file's text measure how long something took? */
export const measuresTime = (text) => /\bperformance\.now\(|\bprocess\.hrtime\b|\bDate\.now\(\)\s*-\s*[A-Za-z_$]/.test(text);

/** The test files that measure time, as vitest's include globs have them. */
export function timedTestFiles(root = ROOT) {
  return fg.sync(["src/**/*.test.ts", "test/**/*.test.ts", "desktop/src/**/*.test.ts"], { cwd: root, ignore: ["**/node_modules/**", "**/dist/**"] })
    .filter((file) => measuresTime(readFileSync(join(root, file), "utf8")))
    .sort();
}

/** The arguments of the two vitest runs. */
export function coverageRuns(timed) {
  return [["run", "--coverage", ...timed.flatMap((file) => ["--exclude", file])], ["run", ...timed]];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const timed = timedTestFiles();
  if (timed.length === 0) throw new Error("no test file that measures time was found: the search for them is broken");
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  console.log(`[test-coverage] ${timed.length} test files measure time and run second, without coverage`);
  // Both, whatever the first says: a failure in one must not hide the other's.
  const codes = coverageRuns(timed).map((args) => spawnSync(process.execPath, [vitest, ...args], { cwd: ROOT, stdio: "inherit" }).status ?? 1);
  process.exitCode = codes.find((code) => code !== 0) ?? 0;
}
