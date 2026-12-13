// The merge gate, end to end, on a one-line comment change cut from the repo's
// current branch. Scratch: removed before this branch is handed back.
//   tsx zz-scratch/zz-gate-e2e.ts <repo>
// Stops (the gate's own stop signal) when zz-scratch/stop exists.
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const repo = process.argv[2];
const kept = join(homedir(), ".lax", "merge-gate");
// A home of its own, so nothing here writes the owner's data folder. Set
// before anything of the app loads; the test runs it starts set their own.
const home = mkdtempSync(join(tmpdir(), "zz-gate-e2e-home-"));
process.env.USERPROFILE = home;
process.env.HOME = home;
process.env.LAX_WORKSPACE = join(home, "app", "workspace");
const data = join(home, ".lax", "merge-gate");
mkdirSync(data, { recursive: true });
if (existsSync(kept)) for (const f of readdirSync(kept)) copyFileSync(join(kept, f), join(data, f));

const stamp = () => new Date().toTimeString().slice(0, 8);
const say = (line: string) => console.log(`${stamp()} [e2e] ${line}`);
say(`home ${home}; kept results copied: ${readdirSync(data).join(", ") || "none"}`);

const { createWorktree, cleanupWorktree } = await import("../src/agency/worktree-lifecycle.js");
const { gateCodeMerge } = await import("../src/agency/merge-gate.js");
const stop = new AbortController();
const watch = setInterval(() => { if (existsSync(join("zz-scratch", "stop")) && !stop.signal.aborted) { say("stop asked for"); stop.abort(); } }, 3000);
const id = `zz-gate-e2e-${Date.now().toString(36)}`;
const started = Date.now();
const wt = createWorktree(id, repo);
if (!wt) throw new Error("no worktree");
say(`worktree ${wt.path} on ${wt.branch}`);
appendFileSync(join(wt.path, "src", "agency", "merge-ledger.ts"), "// Kept per repository and base branch.\n");
try {
  const verdict = await gateCodeMerge(id, null, "zz-gate-e2e", stop.signal);
  say(`verdict: ${JSON.stringify(verdict, null, 2)}`);
} catch (e) {
  say(`the gate threw: ${(e as Error).stack}`);
} finally {
  clearInterval(watch);
  say(`total ${Math.round((Date.now() - started) / 1000)}s`);
  for (const f of readdirSync(data)) {
    const saved = JSON.parse(readFileSync(join(data, f), "utf-8")) as { results?: unknown[]; underLoad?: string[]; unstable?: string[]; twice?: string[]; wholeRuns?: number };
    if (!saved.results) { say(`kept ${f}: ${JSON.stringify(saved)}`); continue; }
    say(`kept ${f}: ${saved.results.length} results, ${saved.wholeRuns} whole run(s), files run in two checkouts: ${(saved.twice ?? []).join(", ")}`);
    for (const u of saved.unstable ?? []) say(`  unstable name: ${u.slice(0, 170)}`);
    for (const u of saved.underLoad ?? []) say(`  fails under load on the base: ${u.slice(0, 170)}`);
  }
  cleanupWorktree(id);
  try { execFileSync("git", ["branch", "-D", wt.branch], { cwd: repo }); say(`removed ${wt.branch}`); }
  catch (e) { say(`could not remove ${wt.branch}: ${(e as Error).message.split("\n")[0]}`); }
}
process.exit(0);
