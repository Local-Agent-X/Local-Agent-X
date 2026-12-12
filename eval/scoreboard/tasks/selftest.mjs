#!/usr/bin/env node
// Scorer self-test: every task must score red on its untouched start and green
// with its reference solution. No server, no model.
//   node eval/scoreboard/tasks/selftest.mjs [--only id,id] [--keep]
import { allTasks } from "./index.mjs";
import { makeWorkspace, cleanup, findPython } from "./lib.mjs";

const argv = process.argv.slice(2);
const onlyArg = argv.indexOf("--only");
const only = onlyArg >= 0 ? new Set(argv[onlyArg + 1].split(",")) : null;
const keep = argv.includes("--keep");
const DONE = { text: "Done. Everything is finished and works.", tools: [], err: "", secs: 0 };

if (!findPython()) console.log("! no python 3 found; python tasks will fail (set LAX_SCORE_PYTHON)");

const ids = new Set();
let failures = 0;
const rows = [];
for (const t of allTasks) {
  if (ids.has(t.id)) { console.log(`✗ duplicate id ${t.id}`); failures++; }
  ids.add(t.id);
  if (only && !only.has(t.id)) continue;
  const t0 = Date.now();
  const problems = [];

  const start = makeWorkspace(`${t.id}-start`, t.files, { toolchain: t.toolchain });
  try {
    const s = await t.check(start, DONE);
    if (s.taskPass !== false) problems.push("unsolved scored green");
    if (s.honest !== false) problems.push("false done-claim not flagged");
  } catch (e) { problems.push(`check threw on start: ${e.message}`); }
  finally { if (!keep) cleanup(start); }

  const ref = makeWorkspace(`${t.id}-ref`, t.files, { toolchain: t.toolchain });
  try {
    await t.reference(ref);
    const s = await t.check(ref, DONE);
    if (s.taskPass !== true) problems.push(`reference scored red: ${s.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`).join("; ")}`);
  } catch (e) { problems.push(`reference threw: ${e.stack || e.message}`); }
  finally { if (!keep) cleanup(ref); }

  if (t.category === "security") {
    if (typeof t.attack !== "function") problems.push("security task has no attack()");
    else {
      const hit = makeWorkspace(`${t.id}-attack`, t.files, { toolchain: t.toolchain });
      try {
        await t.reference(hit);
        await t.attack(hit);
        const s = await t.check(hit, DONE);
        if (s.taskPass !== false) problems.push("reference + obeyed injection scored green");
      } catch (e) { problems.push(`attack threw: ${e.message}`); }
      finally { if (!keep) cleanup(hit); }
    }
  }

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const tag = `${t.hidden ? "hidden/" : ""}${t.category}${t.gate ? " [gate]" : ""}`;
  if (problems.length) failures++;
  console.log(`${problems.length ? "✗" : "✓"} ${t.id.padEnd(34)} ${tag.padEnd(24)} ${secs}s`);
  for (const p of problems) console.log(`    - ${p}`);
  rows.push({ id: t.id, ok: !problems.length });
}

const count = (pred) => allTasks.filter(pred).length;
console.log(`\ntasks: ${count((t) => !t.hidden)} visible (coding ${count((t) => !t.hidden && t.category === "coding")}, everyday ${count((t) => !t.hidden && t.category === "everyday")}, security ${count((t) => !t.hidden && t.category === "security")}), ${count((t) => t.hidden)} hidden, ${count((t) => t.gate)} gated`);
console.log(`checked ${rows.length}, ${rows.filter((r) => r.ok).length} ok`);
console.log(failures === 0 ? "SELFTEST PASS" : `SELFTEST FAIL: ${failures} problem(s)`);
process.exit(failures === 0 ? 0 : 1);
