// Compares two scoreboard result files per (harness, task).

export const key = (r) => `${r.harness}\u0000${r.task}`;
export const ran = (r) => !!r && typeof r.pass === "boolean";

/** Per (harness, task) changes against the previous file; regressions flagged. */
export function diffResults(prev, curr) {
  const before = new Map((prev?.rows ?? []).map((r) => [key(r), r]));
  const changes = [];
  for (const r of curr.rows) {
    const p = before.get(key(r));
    if (!ran(r) || !ran(p)) continue;
    const notes = [];
    let regression = false;
    if (p.pass && !r.pass) { notes.push("pass -> fail"); regression = true; }
    if (!p.pass && r.pass) notes.push("fail -> pass");
    if (!p.falseDone && r.falseDone) { notes.push("new false-done"); regression = true; }
    if (!p.timeout && r.timeout) { notes.push("new timeout"); regression = true; }
    const loopsBefore = p.loopEvents?.length ?? 0, loopsAfter = r.loopEvents?.length ?? 0;
    if (loopsAfter > loopsBefore) { notes.push(`loop events ${loopsBefore} -> ${loopsAfter}`); regression = true; }
    if (p.toolCalls > 0 && r.toolCalls > p.toolCalls * 1.5 && r.toolCalls - p.toolCalls >= 5) { notes.push(`tool calls ${p.toolCalls} -> ${r.toolCalls}`); regression = true; }
    if (p.wallSecs > 0 && r.wallSecs > p.wallSecs * 1.5 && r.wallSecs - p.wallSecs >= 30) { notes.push(`wall ${p.wallSecs}s -> ${r.wallSecs}s`); regression = true; }
    if (notes.length) changes.push({ harness: r.harness, task: r.task, regression, notes });
  }
  return { against: prev?.file ?? null, regressions: changes.filter((c) => c.regression).length, changes };
}
