/**
 * Scorer entry point — given a parsed scenario + a running app URL,
 * drive it via Playwright, judge the result, return a ScoreReport.
 *
 * Caller is responsible for starting the dev server (use app-launcher)
 * and stopping it after scoring. This separation means one launched
 * app can be scored against MANY scenarios without restarting it, which
 * is the typical phase-gate case (a whole phase of scenarios at once).
 */

import type { ScoreOptions, ScoreReport } from "./types.js";
import { driveScenario, type DriverTrace } from "./driver.js";
import { driveAndroidScenario } from "./android-driver.js";
import { judgeScenario } from "./judge.js";
import { SETUP_STEP_INDEX, stepName } from "./context-setup.js";

const DEFAULT_THRESHOLD = 7;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/** How many step screenshots the judge sees, beside the final page. */
const STEP_SHOTS = 3;

/**
 * The screenshots the judge reads a scenario's look from: a few taken after
 * steps, spread over the run, then the final page. Each image costs the judge
 * a call's worth of tokens, so not every step's.
 */
export function screenshotsForJudge(trace: Pick<DriverTrace, "steps" | "stepScreenshots" | "finalScreenshotBase64">): Array<{ after: string; base64: string }> {
  const taken = trace.stepScreenshots
    .map((base64, i) => ({ after: String(trace.steps[i]?.index ?? i + 1), base64 }))
    .filter((s) => s.base64);
  // The last step's page is the final page: shown once, as "final".
  const before = trace.finalScreenshotBase64 ? taken.slice(0, -1) : taken;
  const picked = before.length <= STEP_SHOTS ? before : Array.from({ length: STEP_SHOTS }, (_, k) => before[Math.round((k * (before.length - 1)) / (STEP_SHOTS - 1))]);
  return [...picked, ...(trace.finalScreenshotBase64 ? [{ after: "final", base64: trace.finalScreenshotBase64 }] : [])];
}

export async function scoreScenario(opts: ScoreOptions): Promise<ScoreReport> {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const startedAt = Date.now();

  const wallclock = new AbortController();
  const wallTimer = setTimeout(() => wallclock.abort(new Error(`scenario review exceeded its ${timeoutMs / 1000}s deadline`)), timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, wallclock.signal]) : wallclock.signal;
  let steps: ScoreReport["steps"] = [];

  try {
    signal.throwIfAborted();
    const android = opts.launch.android;
    const trace = android?.serial && android.baseline
      ? await driveAndroidScenario({ scenario: opts.scenario, spec: { ...android, serial: android.serial, baseline: android.baseline }, signal })
      : await driveScenario({ scenario: opts.scenario, baseUrl: opts.launch.readyUrl, signal });
    steps = trace.steps;
    signal.throwIfAborted();
    const blocked = steps.find(step => step.driverError);
    if (blocked) throw new Error(`The driver could not finish ${stepName(blocked.index)}: ${blocked.driverError}`);
    // A starting state the judge could not put in place says nothing of the
    // app: judging the steps from a fresh app failed it for data never there.
    const unreachable = steps.find(step => step.index === SETUP_STEP_INDEX && step.status === "skipped");
    if (unreachable) throw new Error(`The judge could not set up the scenario's starting state: ${unreachable.outcome}`);

    const verdict = await judgeScenario({
      scenario: opts.scenario,
      steps: trace.steps,
      finalUrl: trace.finalUrl,
      screenshots: screenshotsForJudge(trace),
    }, signal);
    signal.throwIfAborted();

    // A step that failed fails the scenario whatever the judge scored, and
    // says so where the fix round reads it: a "10/10, looks good" beside a
    // failed scenario gave the builder nothing to fix.
    // By number only: a step's outcome quotes the sealed scenario (the phrase
    // it checks, the selector it used), and these criteria go to the builder,
    // who never sees the scenarios. The judge read the outcomes themselves.
    const failedSteps = steps.filter(step => step.status === "fail").map(step => `${stepName(step.index)} failed in the browser`);
    return {
      scenarioPath: opts.scenario.path,
      scenarioTitle: opts.scenario.title,
      score: verdict.score,
      passed: verdict.score >= threshold && failedSteps.length === 0,
      steps: trace.steps,
      metCriteria: verdict.metCriteria,
      failedCriteria: [...failedSteps, ...verdict.failedCriteria],
      reasoning: verdict.reasoning,
      durationMs: Date.now() - startedAt,
    };
  } catch (e) {
    const reason = signal.aborted ? signal.reason : e;
    const message = reason instanceof Error ? reason.message : String(reason);
    return {
      scenarioPath: opts.scenario.path,
      scenarioTitle: opts.scenario.title,
      score: 0,
      passed: false,
      steps,
      metCriteria: [],
      failedCriteria: [],
      reasoning: `Scenario unverified: ${message}`,
      durationMs: Date.now() - startedAt,
      abortReason: message,
    };
  } finally {
    clearTimeout(wallTimer);
  }
}
