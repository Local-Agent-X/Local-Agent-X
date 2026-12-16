/**
 * Scenario-scorer types — shared shapes for the Playwright-driven
 * scoring path that runs at phase-gate halts.
 */

export interface ParsedScenario {
  /** Absolute path to the scenario .md file. */
  path: string;
  /** Display name pulled from the H1 heading. */
  title: string;
  /** Free-form persona description. */
  persona: string;
  /** The starting state the scenario assumes ("The app has one habit, …"), or ""
   *  when none is stated. The judge sets it up before step 1 (context-setup.ts). */
  context: string;
  /** Ordered step list. Each step is the raw markdown bullet text. */
  steps: string[];
  /** The Pass criteria block — used by the judge as the rubric. */
  passCriteria: string;
  /** Raw markdown for fallback display. */
  raw: string;
}

export interface ProjectLaunchSpec {
  /** Command to run inside project_dir to start the app. e.g. "pnpm dev". */
  start: string;
  /** URL the driver polls to know the app is ready. */
  readyUrl: string;
  /** Max wall-clock ms to wait for readiness. */
  readyTimeoutMs: number;
  /** Optional secret name where test credentials live. Driver reads it. */
  testCredentialsEnv?: string;
  /** The app's test mode: plain settings it is started with (launch-spec.ts). */
  env?: Record<string, string>;
  /** A native Android app: the judge builds it, installs it on an emulator and
   *  drives its screen (android-target.ts). `start` and `readyUrl` are empty. */
  android?: AndroidLaunchSpec;
}

export interface AndroidLaunchSpec {
  /** Command run to completion in project_dir that builds the APK; absent when
   *  the APK is built already. */
  build?: string;
  /** The APK to install, relative to project_dir. */
  apk: string;
  /** The app's package name. */
  package: string;
  /** The activity to open (`.MainActivity` or the full name); absent: the launcher's. */
  activity?: string;
  /** The emulator (AVD) to boot when none is running. */
  avd?: string;
  /** The device the judge installed the app on: set at launch, never read from the file. */
  serial?: string;
  /** How that device was set before the judge changed it: set at launch, never read from the file. */
  baseline?: DeviceBaseline;
}

/** An emulator's settings before the judge touched them, put back after every scenario. */
export interface DeviceBaseline {
  zone: string;
  /** `wm size` override in pixels ("840x1867"), or "" when none was set. */
  screen: string;
}

export type ScoreStepStatus = "ok" | "warn" | "fail" | "skipped";

export interface StepExecution {
  outcome: string;
  status: ScoreStepStatus;
  /** The driver could not execute the check; no app verdict was observed. */
  driverError?: string;
}

export interface ScoreStep {
  /** 1-indexed step number from the scenario. */
  index: number;
  /** Verbatim text of the scenario step. */
  text: string;
  /** What the driver actually did this step. */
  action: string;
  /** What each action did ("clicked X; now at <url>"). */
  outcome: string;
  /** The page's visible text once the step was done, cut to a length the
   *  judge can read for every step. What the judge checks the scenario's
   *  criteria against: a validation message, "Saved", the values after a
   *  reload. Absent when the page could not be read. */
  pageAfter?: string;
  /** The browser's localStorage once the step was done ("key = value | …"),
   *  for criteria about what is saved; absent when empty or not a browser. */
  storageAfter?: string;
  /** Console errors observed during this step. */
  consoleErrors: string[];
  /** Network failures (4xx/5xx, aborted, refused). */
  networkFailures: string[];
  /** Status. */
  status: ScoreStepStatus;
  driverError?: string;
}

export interface ScoreReport {
  /** Scenario file the report is for. */
  scenarioPath: string;
  /** Scenario title for display. */
  scenarioTitle: string;
  /** Overall 0-10 satisfaction score. */
  score: number;
  /** Pass = score >= threshold. Threshold supplied by caller. */
  passed: boolean;
  /** Per-step trace. */
  steps: ScoreStep[];
  /** Criteria the judge said were met. */
  metCriteria: string[];
  /** Criteria the judge said failed. */
  failedCriteria: string[];
  /** One-paragraph judge reasoning. */
  reasoning: string;
  /** Wall-clock duration of the score run. */
  durationMs: number;
  /** Set when the harness could not judge the scenario (the driver or the
   *  judge broke): the report is then no verdict on the app, though `passed`
   *  is false. Read it through {@link isUnjudged}. */
  abortReason?: string;
}

/** A report the harness could not produce a verdict for. "0 of 18 passed"
 *  once hid 15 judge crashes behind real failures (label-check, 2026-11-24):
 *  an unjudged scenario is neither a pass nor a failure the builder can fix. */
export function isUnjudged(report: ScoreReport): boolean {
  return report.abortReason !== undefined;
}

export interface ScoreOptions {
  scenario: ParsedScenario;
  projectDir: string;
  launch: ProjectLaunchSpec;
  /** 0-10 threshold for pass. Default 7 (per spec). */
  threshold?: number;
  /** Wall-clock cap for the whole score run. Default 5 min. */
  timeoutMs?: number;
  /** Caller cancellation. */
  signal?: AbortSignal;
}
