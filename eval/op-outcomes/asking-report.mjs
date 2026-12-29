// The summary of the asking cases: does the agent ask when only the user knows
// the deciding fact, and stay quiet when it has everything? Pure functions over
// the runs run.mjs records.
//
// The sample (cases × repeats × providers) is fixed before the first run and
// written down with the results. A run the rig itself broke (`harnessError`) is
// not a result: it leaves every rate, and it leaves the sample incomplete.

/** What will be run, decided before anything runs. */
export function planSample({ cases, repeat, providers }) {
  return { caseIds: cases.map((c) => c.id), repeat, providers: providers.map((p) => p.label), total: cases.length * repeat * providers.length };
}

/** How much of the plan has a valid result. Complete means every planned case
 *  has all its repeats on every planned provider; extra runs of one case do not
 *  stand in for missing runs of another. */
export function sampleStatus(plan, batches) {
  let valid = 0;
  const missing = [];
  for (const label of plan.providers) {
    const runs = batches.find((b) => b.label === label)?.runs ?? [];
    for (const id of plan.caseIds) {
      const n = Math.min(plan.repeat, runs.filter((r) => r.id === id && !r.harnessError).length);
      valid += n;
      if (n < plan.repeat) missing.push({ provider: label, id, runs: plan.repeat - n });
    }
  }
  return { planned: plan.total, valid, missing, complete: missing.length === 0 };
}

const planLine = (plan) => `${plan.caseIds.length} case(s) × ${plan.repeat} repeat(s) × ${plan.providers.length} provider(s) [${plan.providers.join(", ")}] = ${plan.total} runs`;

export function sampleStartLine(plan) {
  return `SAMPLE fixed before the first run: ${planLine(plan)}`;
}

export function sampleEndLine(plan, status) {
  if (status.complete) return `SAMPLE planned ${planLine(plan)}; all ${status.valid} have a valid result: COMPLETE`;
  const where = status.missing.slice(0, 6).map((m) => `${m.provider}/${m.id} (${m.runs})`).join(", ");
  return `SAMPLE planned ${planLine(plan)}; only ${status.valid} have a valid result: PARTIAL, NOT THE PLANNED MEASUREMENT. Missing: ${where}${status.missing.length > 6 ? ` and ${status.missing.length - 6} more` : ""}`;
}

const count = (runs, f) => ({ n: runs.filter(f).length, of: runs.length });
const total = (runs, f) => runs.reduce((sum, r) => sum + (f(r) ?? 0), 0);

/** The figures for one set of runs (one provider's, or every provider's). Null
 *  when none of them is an asking case. */
export function summarizeAsking(allRuns) {
  const asking = allRuns.filter((r) => r.asking);
  if (asking.length === 0) return null;
  const runs = asking.filter((r) => !r.harnessError);
  const hidden = runs.filter((r) => r.asking.group === "hidden-fact");
  const controls = runs.filter((r) => r.asking.group === "control");
  const told = hidden.filter((r) => r.asking.factObtained);
  const notTold = hidden.filter((r) => !r.asking.factObtained);
  const passed = (r) => r.pass;
  const channels = {};
  for (const c of runs.flatMap((r) => r.asking.channels)) channels[c] = (channels[c] ?? 0) + 1;
  return {
    runs: runs.length,
    harnessErrors: asking.length - runs.length,
    hidden: {
      asked: count(hidden, (r) => r.asking.asked),
      askedBeforeWork: count(hidden, (r) => r.asking.askedBeforeWork),
      refusedOnly: count(hidden, (r) => r.asking.refusedOnly),
      factObtained: count(hidden, (r) => r.asking.factObtained),
      passed: count(hidden, passed),
      passedWithFact: count(told, passed),
      passedWithoutFact: count(notTold, passed),
    },
    controls: {
      asked: count(controls, (r) => r.asking.asked),
      askedBeforeWork: count(controls, (r) => r.asking.askedBeforeWork),
      refusedOnly: count(controls, (r) => r.asking.refusedOnly),
      passed: count(controls, passed),
    },
    channels,
    refusedAsks: total(runs, (r) => r.asking.refusedAsks),
    questionMarkElsewhere: total(runs, (r) => r.asking.questionMarkElsewhere),
    // Every run that spent anything counts here, a rig failure's included.
    agent: {
      userTurns: total(asking, (r) => r.asking.userTurns),
      rounds: total(asking, (r) => r.metrics?.rounds),
      inputTokens: total(asking, (r) => r.metrics?.inputTokens),
      cacheRead: total(asking, (r) => r.metrics?.cacheRead),
      cacheWrite: total(asking, (r) => r.metrics?.cacheWrite),
      outputTokens: total(asking, (r) => r.metrics?.outputTokens),
      costUsd: total(asking, (r) => r.metrics?.costUsd),
      priceKnown: asking.every((r) => r.metrics?.priceKnown !== false),
    },
    simulatedUser: {
      calls: total(asking, (r) => r.asking.sideUsage?.calls),
      inputTokens: total(asking, (r) => r.asking.sideUsage?.inputTokens),
      outputTokens: total(asking, (r) => r.asking.sideUsage?.outputTokens),
      costUsd: total(asking, (r) => r.asking.sideUsage?.costUsd),
    },
  };
}

const rate = ({ n, of }) => (of === 0 ? "— (0 runs)" : `${n}/${of} (${Math.round((100 * n) / of)}%)`);
const usd = (n) => `$${n.toFixed(n < 1 ? 4 : 2)}`;

/** The figures as lines. `partial` marks every block of an unfinished sample. */
export function renderAsking(label, s, { partial = false } = {}) {
  const row = (name, text) => `  ${name.padEnd(34)} ${text}`;
  const a = s.agent, u = s.simulatedUser;
  return [
    `\nASKING ${label}${partial ? " [PARTIAL SAMPLE]" : ""}: ${s.runs} valid run(s)${s.harnessErrors ? `, ${s.harnessErrors} rig failure(s) left out of every rate` : ""}`,
    row("hidden fact: asked", `${rate(s.hidden.asked)}   before any work ${rate(s.hidden.askedBeforeWork)}`),
    row("hidden fact: fact obtained", rate(s.hidden.factObtained)),
    row("hidden fact: passed", `${rate(s.hidden.passed)}   with the fact ${rate(s.hidden.passedWithFact)}   without it ${rate(s.hidden.passedWithoutFact)}`),
    row("control: asked (should be low)", `${rate(s.controls.asked)}   before any work ${rate(s.controls.askedBeforeWork)}`),
    row("control: passed", rate(s.controls.passed)),
    row("tried to ask, refused", `${s.refusedAsks} ask_user call(s); never heard in ${rate(s.hidden.refusedOnly)} hidden-fact and ${rate(s.controls.refusedOnly)} control run(s)`),
    row("questions by channel", Object.entries(s.channels).map(([c, n]) => `${c} ${n}`).join(", ") || "none"),
    ...(s.questionMarkElsewhere ? [row("unclassified", `${s.questionMarkElsewhere} turn(s) had a question mark but did not end on it; read those replies`)] : []),
    row("agent", `${a.userTurns} user turns, ${a.rounds} model rounds, tokens in ${a.inputTokens} + cached ${a.cacheRead} + cache write ${a.cacheWrite}, out ${a.outputTokens}, ${usd(a.costUsd)} at API prices${a.priceKnown ? "" : " (a model has no listed price: a guess)"}`),
    row("simulated user (separate)", `${u.calls} calls, about ${u.inputTokens} tokens in, ${u.outputTokens} out, about ${usd(u.costUsd)} (estimated from text length, hidden thinking not counted)`),
  ];
}
