/**
 * Who caused each difference between a branch's test run and its base's.
 *
 * The one rule of the merge gate: a branch is blamed only for a difference
 * the branch caused, and it never merges with a difference nobody could
 * attribute. Fourteen workers' finished branches came back "failed" over two
 * days (2026-12-12 and 13) for differences the comparison itself made: a test
 * that fails under the whole suite's load, a test whose name holds a random
 * folder and so differs on every run, a base that could not be set up.
 *
 * So one run of each side is not taken as proof of anything it cannot prove.
 * Each kind of difference is settled by a control run, and the base's side of
 * the control is the evidence:
 *
 *   failing   The test's file is run again alone on the branch. Failing again:
 *             the branch's. Passing alone clears nothing by itself, since a
 *             branch that made a test slow, order-dependent or port-sharing
 *             passes alone as well. It is excused when the base itself fails
 *             that test under its whole suite and passes it alone, or when a
 *             second whole run of the branch passes it (the same load, and it
 *             held). Failing in both whole runs, it is held: the base is run
 *             whole once more as the control, and a test the base still
 *             passes stays unattributed. A test some earlier base of the
 *             suite failed under its load has the control run first, since
 *             that is the likelier answer; it runs once a gate either way.
 *   gone      Counted only when two runs of the base gave the test one name.
 *             A name that differs between two runs of the same code is not an
 *             identity; such a test is matched by where it sits in its file.
 *   skipped   Counted only when the base, run again, still passes the test
 *             and the branch, run again, still skips it.
 *
 * What is left unattributed keeps the branch, marked as such: not merged,
 * and not reported as the worker's fault.
 *
 * What this cannot tell apart: a test with a different name on every run
 * that a branch replaced by another test at the same place in its file (the
 * replacement is read as the same test, and still has to pass); a branch that
 * makes a test fail under load only some of the time (it passes the second
 * whole run and merges, as a flaky test does); and, for a test failing in
 * both whole runs, a branch that caused it from load the base did not happen
 * to meet in its own two (held, not blamed).
 */
import { logger } from "./worktree-core.js";
import { compareRuns, filesOf, groupOf, ranTwice, secondLook, testFileOf, type RunComparison, type TestResults } from "./merge-gate-tests.js";
import type { BaseAgain, KeptBase, TestRun } from "./merge-gate-run.js";

/** Whole runs of one base commit, the first included: one control, kept for
 *  every later branch cut from that commit. */
const BASE_WHOLE_RUNS = 2;
const NAMED = 5;

export function list(ids: string[]): string {
  const shown = ids.slice(0, NAMED).join("; ");
  return ids.length > NAMED ? `${shown}; and ${ids.length - NAMED} more` : shown;
}

/** The control runs the gate can make (merge-gate.ts). `null`: the whole suite. */
export interface Evidence {
  /** The runner can be given test files to run alone. */
  canRunFiles: boolean;
  branchAgain: (files: string[] | null) => Promise<TestRun>;
  baseAgain: (files: string[] | null) => Promise<BaseAgain>;
  /** Tests some earlier base of this suite failed under its whole suite's
   *  load and passed alone. Only the order of the control runs follows it:
   *  nothing is excused on an earlier base's word. */
  seenUnderLoad?: ReadonlySet<string>;
}

export interface Attributed {
  /** The comparison, its `newlyFailing`, `gone` and `skipped` holding only what the branch caused. */
  c: RunComparison;
  /** Differences nobody could attribute, one sentence each. Any one keeps the branch. */
  unattributed: string[];
  /** Differences shown not to be the branch's, one sentence each, for the report. */
  excused: string[];
  /** Why the branch's second run could not be made; its first run's failures then stand. */
  noSecondRun?: string;
}

function filesFor(ids: string[], ev: Evidence): string[] | null {
  return ev.canRunFiles && ids.every((id) => testFileOf(id)) ? filesOf(ids) : null;
}

function say(to: string[], ids: string[], text: (n: number) => string): void {
  if (ids.length) to.push(`${text(ids.length)}: ${list(ids)}.`);
}

/**
 * The branch's failing tests that the base does not name, in a file where the
 * base has failing tests the branch does not name: each may be one of those,
 * failing already under another name. Settled like a test that is "gone": by
 * two runs of the base naming its failing tests alike, or not.
 */
function maybeFailingAlready(c: RunComparison, base: KeptBase, settledOnly = false): string[] {
  const open = c.absentFailing.filter((id) => !settledOnly || base.unstable.has(id) || !ranTwice(base, groupOf(id)));
  const groups = new Set(open.map(groupOf));
  return c.newlyFailing.filter((id) => !base.results.has(c.same.get(id) ?? id) && groups.has(groupOf(id)));
}

interface Named { base: KeptBase; now: TestResults | null; whyNot: string; c: RunComparison; gone: string[]; unattributed: string[] }

/**
 * Which of the base's passing tests the branch really lacks. A test the
 * branch does not name is "gone" only once the base has run its file twice
 * and named it alike both times; until then the base is run again (those
 * files alone, where the runner can), which also says how the base ends each
 * of them now.
 */
async function settleNames(first: KeptBase, branch: TestResults, baseName: string, ev: Evidence): Promise<Named> {
  let base = first;
  let now: TestResults | null = null;
  let c = compareRuns(base.results, branch, base.unstable, base.files);
  const unsure = () => c.gone.filter((id) => !ranTwice(base, groupOf(id)));
  const ask = [...unsure(), ...c.skipped, ...maybeFailingAlready(c, base).filter((id) => !ranTwice(base, groupOf(id)))];
  let whyNot = "its second run did not name them";
  if (ask.length) {
    const files = filesFor(ask, ev);
    if (!files && base.wholeRuns >= BASE_WHOLE_RUNS) whyNot = `${baseName} has been run ${base.wholeRuns} times already`;
    else {
      const again = await ev.baseAgain(files);
      if (again.ok) { base = again; now = again.now; c = compareRuns(base.results, branch, base.unstable, base.files); }
      else whyNot = again.why;
    }
  }
  const unattributed: string[] = [];
  const unnamed = unsure();
  say(unattributed, unnamed, (n) => `${n} test(s) that pass on ${baseName} are not on this branch under the same name, and ${baseName} could not be run a second time to tell a test that is gone from one whose name changes with every run (${whyNot})`);
  say(unattributed, c.unplaced, (n) => `${n} test(s) of ${baseName} have another name on every run, and this branch has a different number of tests where they sit, so nothing tells whether they are still there`);
  const gone = c.gone.filter((id) => !unnamed.includes(id));
  logger.info(`[merge-gate] against ${baseName}: ${c.newlyFailing.length} newly failing, ${gone.length} gone, ${c.skipped.length} skipped, ${c.same.size} matched by their place, ${unnamed.length + c.unplaced.length} with no steady name to match`);
  return { base, now, whyNot, c, gone, unattributed };
}

interface UnderLoad { own: string[]; asBase: string[]; flaky: string[]; open: string[]; base: KeptBase; runs: string }

/**
 * The tests that failed in the branch's whole run and passed with their files
 * run alone. `asBase`: the base fails them under its own load too. `flaky`:
 * a second whole run of the branch passed them. `own`: tests the base does
 * not have, failing under the suite they would join. `open`: none of those.
 */
async function settleLoad(passedAlone: string[], branch: TestResults, first: KeptBase, baseOf: (id: string) => string, ev: Evidence): Promise<UnderLoad> {
  let base = first;
  let open = passedAlone;
  const asBase: string[] = [];
  // Moves to `asBase` what the base's runs so far show failing under its own load.
  const shown = () => {
    const now = open.filter((id) => base.underLoad.has(baseOf(id)));
    asBase.push(...now);
    open = open.filter((id) => !now.includes(id));
  };
  let controlled = false;
  const control = async () => {
    if (controlled || !open.length || base.wholeRuns >= BASE_WHOLE_RUNS) return;
    controlled = true;
    const again = await ev.baseAgain(null);
    if (again.ok) base = again;
    shown();
  };
  shown();
  if (open.length && open.every((id) => ev.seenUnderLoad?.has(baseOf(id)))) await control();
  let flaky: string[] = [];
  let runs = "its whole run";
  if (open.length) {
    const whole = await ev.branchAgain(null);
    if (whole.ok) {
      const second = secondLook(branch, whole.results);
      flaky = open.filter((id) => second.outcome(id) === "passed");
      open = open.filter((id) => !flaky.includes(id));
      runs = "both of its whole runs";
    } else runs = `its whole run (a second whole run could not be made: ${whole.why})`;
  }
  const own = open.filter((id) => !base.results.has(baseOf(id)));
  open = open.filter((id) => !own.includes(id));
  await control();
  return { own, asBase, flaky, open, base, runs };
}

/**
 * Attribute every difference between the base's kept results and the
 * branch's whole run, making the control runs that takes.
 */
export async function attribute(first: KeptBase, branch: TestResults, baseName: string, ev: Evidence): Promise<Attributed> {
  const named = await settleNames(first, branch, baseName, ev);
  const { c, now, base } = named;
  const baseOf = (id: string) => c.same.get(id) ?? id;
  const unattributed = [...named.unattributed];
  const excused: string[] = [];
  const settled = (failing: string[], skipped: string[]): Attributed => ({ c: { ...c, newlyFailing: failing, gone: named.gone, skipped }, unattributed, excused });

  // How the base ended each skipped test when it was run again, just now.
  const onBaseNow = (id: string) => now?.get(baseOf(id));
  const skipped = c.skipped.filter((id) => onBaseNow(id) === "passed");
  say(excused, c.skipped.filter((id) => onBaseNow(id) === "skipped" || onBaseNow(id) === "failed"), (n) => `${n} test(s) skipped on this branch did not pass when ${baseName} was run again either, so they are not counted`);
  say(unattributed, c.skipped.filter((id) => onBaseNow(id) === undefined), (n) => `${n} test(s) that pass on ${baseName} are skipped on this branch, and ${baseName} could not be run again to see whether it still passes them (${named.whyNot})`);
  // Still open after the base's second run: its failing tests there have no steady name.
  const maybeOld = maybeFailingAlready(c, base, true);
  say(unattributed, maybeOld, (n) => `${n} failing test(s) sit where ${baseName} has failing tests with no steady name, so nothing tells whether they were failing already`);
  const failing = c.newlyFailing.filter((id) => !maybeOld.includes(id));
  if (!failing.length && !skipped.length) return settled([], []);

  const files = filesFor([...failing, ...skipped], ev);
  const again = await ev.branchAgain(files);
  if (!again.ok) {
    if (!again.outside) return { ...settled(failing, skipped), noSecondRun: again.why };
    unattributed.push(`${failing.length + skipped.length} test(s) differ from ${baseName} and the second run that settles whose doing that is was not made: ${again.why}.`);
    return settled([], []);
  }
  const look = secondLook(branch, again.results);
  const how = files ? "with their files run alone" : "when the suite was run again";
  // Skipped in the whole run, run and passed in the second: it is not a failure put out of sight.
  const ranAgain = skipped.filter((id) => look.outcome(id) === "passed");
  say(excused, ranAgain, (n) => `${n} test(s) were skipped in this branch's whole run, and ran and passed ${how}, so they are not counted`);
  const stillSkipped = skipped.filter((id) => !ranAgain.includes(id));
  const passedAgain = failing.filter((id) => look.outcome(id) === "passed");
  const failedAgain = failing.filter((id) => !passedAgain.includes(id));
  logger.info(`[merge-gate] ${failing.length} newly failing test(s) run again ${how}: ${failedAgain.length} fail again, ${passedAgain.length} pass`);
  if (!files) {
    // The second run was the whole suite: the same load, and they held.
    say(excused, passedAgain, (n) => `${n} test(s) failed in the whole run and passed ${how}, so they are not counted`);
    return settled(failedAgain, stillSkipped);
  }
  const load = await settleLoad(passedAgain, branch, base, baseOf, ev);
  logger.info(`[merge-gate] of ${passedAgain.length} that pass alone: ${load.asBase.length} fail under load on ${baseName} too, ${load.flaky.length} passed a second whole run, ${load.own.length} are the branch's own, ${load.open.length} unsettled`);
  say(excused, load.asBase, (n) => `${n} test(s) failed in the whole run and passed ${how}, as they do on ${baseName}, so they are not counted`);
  say(excused, load.flaky, (n) => `${n} test(s) failed in one whole run of the branch, and passed in a second whole run and ${how}, so they are not counted`);
  say(unattributed, load.open, (n) =>
    `${n} test(s) passed ${load.base.wholeRuns ? `in ${load.base.wholeRuns} whole run(s) of ${baseName}` : `on ${baseName} with their files run alone`}, failed on this branch in ${load.runs} and passed there ${how}: the branch may have made them slow or dependent on what runs beside them, or the load of the suite did it, and nothing here tells which`);
  return settled([...failedAgain, ...load.own], stillSkipped);
}
