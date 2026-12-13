// The saved results of a real whole run of the base, against two real runs
// here of the three test files whose names hold a temp folder or the checkout.
// Run 1 stands for the base run a second time, run 2 for a branch.
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { compareRuns, groupOf, parseJestJson, secondLook, withoutCheckout, type TestOutcome, type TestResults } from "../src/agency/merge-gate-tests.js";

const FILES = new Set(["test/named-files-seam.test.ts", "test/synthetic-sessions.test.ts", "src/data-lineage/path-command-session-taint.test.ts"]);
const dir = join(homedir(), ".lax", "merge-gate");
const file = readdirSync(dir).find((f) => !f.startsWith("suite-"))!;
const saved = JSON.parse(readFileSync(join(dir, file), "utf-8")) as { results: Array<[string, TestOutcome]> };
const base: TestResults = new Map(saved.results.filter(([id]) => FILES.has(groupOf(id))));
const run = (n: number) => withoutCheckout(parseJestJson(readFileSync(join("zz-scratch", `r${n}.json`), "utf-8"), process.cwd()), process.cwd());
const again = run(1);
const branch = run(2);
console.log(`saved base: ${base.size} tests in these files; second run: ${again.size}; branch run: ${branch.size}`);

const before = compareRuns(base, branch);
console.log(`names as identities (main): ${before.gone.length} gone, ${before.added} added, ${before.newlyFailing.length} newly failing`);
for (const id of before.gone) console.log(`  gone: ${id.slice(0, 150)}`);

const look = secondLook(base, again);
console.log(`two runs of the same tests name ${look.unstable.size} differently`);
const after = compareRuns(base, branch, look.unstable);
console.log(`with those matched by place: ${after.gone.length} gone, ${after.unplaced.length} unplaced, ${after.same.size} matched, ${after.added} added, ${after.newlyFailing.length} newly failing, ${after.skipped.length} skipped`);
for (const id of [...after.gone, ...after.unplaced]) console.log(`  still open: ${id.slice(0, 150)}`);
