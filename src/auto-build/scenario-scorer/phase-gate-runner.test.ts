// The one scoring run (scoreScenarioFiles) keeps three answers apart: a pass,
// a failure the app earned, and a scenario the harness could not judge. Before,
// a judge that returned garbage or a browser that hit a dead port read as
// "fail, 0/10", and label-check's suite came back "0 of 18 passed" with most of
// them crashes (2026-11-24).
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  exitCode: null as number | null,
  results: [] as Array<Record<string, unknown>>,
  calls: 0,
  stopped: 0,
  launched: 0,
  afterScore: undefined as (() => void) | undefined,
}));
vi.mock("./app-launcher.js", () => ({
  launchApp: vi.fn(async () => (fake.launched++, {
    proc: { get exitCode() { return fake.exitCode; } },
    stop: async () => { fake.stopped++; },
    stdout: [], stderr: ["listen EADDRINUSE\n"], url: "http://127.0.0.1:7070/",
  })),
}));
vi.mock("./android-target.js", () => ({
  prepareAndroidTarget: vi.fn(async (_dir: string, l: { android: object }) => (fake.launched++, {
    spec: { ...l.android, serial: "emulator-5554" },
    stop: async () => { fake.stopped++; },
  })),
}));
// A file named "prose" is one the real parser refuses: a paragraph, no steps.
vi.mock("./parser.js", () => ({
  parseScenarioFile: (path: string) => {
    if (path.includes("prose")) throw new Error(`scenario ${path} has no Steps: list — cannot drive`);
    return { path, title: path };
  },
}));
vi.mock("./scorer.js", () => ({
  scoreScenario: vi.fn(async (opts: { scenario: { path: string } }) => {
    fake.calls++;
    const { exitAfter, ...next } = (fake.results.shift() ?? {}) as { exitAfter?: number };
    if (exitAfter !== undefined) fake.exitCode = exitAfter;
    fake.afterScore?.();
    return { scenarioPath: opts.scenario.path, scenarioTitle: opts.scenario.path, score: 8, passed: true, steps: [], metCriteria: [], failedCriteria: [], reasoning: "", durationMs: 1, ...next };
  }),
}));

const { scoreScenarioFiles } = await import("./phase-gate-runner.js");
const launch = { start: "npm start", readyUrl: "http://127.0.0.1:7070/", readyTimeoutMs: 5000 };
const run = (paths: string[]) => scoreScenarioFiles({ projectDir: "/proj", launch, scenarioPaths: paths });
const crash = (reason: string) => ({ score: 0, passed: false, abortReason: reason });

beforeEach(() => { fake.exitCode = null; fake.results = []; fake.calls = 0; fake.stopped = 0; fake.launched = 0; fake.afterScore = undefined; });

// Every scenario of two builds was a prose paragraph. Each was skipped with a
// log line and counted nowhere, the run came back "proceed" with no reports,
// and every chunk landed as "scenarios 0/0 passed" (2026-11-26).
describe("scoreScenarioFiles: a scenario the judge cannot drive", () => {
  it("a suite it cannot drive at all is unjudged, every file named, and the app is not started for it", async () => {
    const out = await run(["01-prose.md", "02-prose.md"]);
    expect(out.kind).toBe("unjudged");
    if (out.kind !== "unjudged") return;
    expect(out.reports.map((r) => r.scenarioPath)).toEqual(["01-prose.md", "02-prose.md"]);
    expect(out.unjudgedReports).toHaveLength(2);
    expect(out.unjudgedReports[0].abortReason).toMatch(/^cannot drive: .*no Steps/);
    expect(out.reports.every((r) => !r.passed)).toBe(true);
    expect(fake.launched).toBe(0);
  });

  it("one it cannot drive is reported beside the ones it scored, never dropped", async () => {
    fake.results = [{ score: 9, passed: true }];
    const out = await run(["01-a.md", "02-prose.md"]);
    expect(out.kind).toBe("unjudged");
    if (out.kind !== "unjudged") return;
    expect(out.reports.map((r) => [r.scenarioPath, r.passed])).toEqual([["01-a.md", true], ["02-prose.md", false]]);
    expect(out.unjudgedReports.map((r) => r.scenarioPath)).toEqual(["02-prose.md"]);
    expect(fake.calls).toBe(1);
  });

  it("a run given nothing to judge is not a pass", async () => {
    const out = await run([]);
    expect(out.kind).toBe("no-spec");
    expect(fake.launched).toBe(0);
  });
});

describe("scoreScenarioFiles", () => {
  // launchApp stops the app on the same signal, so after a cancel the app's
  // exit is the cancel's doing: it must not read as the app crashing.
  it("a cancel ends scoring as interrupted, never as the app stopping", async () => {
    const controller = new AbortController();
    fake.results = [{ exitAfter: 1 }];
    fake.afterScore = () => controller.abort(new Error("cancelled"));
    const out = await scoreScenarioFiles({ projectDir: "/proj", launch, scenarioPaths: ["01-a.md", "02-b.md"], signal: controller.signal });
    expect(out).toEqual({ kind: "error", reason: "aborted mid-scoring" });
    expect(fake.calls).toBe(1);
    expect(fake.stopped).toBe(1);
  });
  it("tries a scenario the harness could not judge once more, and takes the second answer", async () => {
    fake.results = [crash("judge returned unparseable response"), { score: 9, passed: true }];
    const out = await run(["01-a.md"]);
    expect(fake.calls).toBe(2);
    expect(out.kind).toBe("proceed");
  });

  it("twice unjudged is its own outcome, never a failure", async () => {
    fake.results = [crash("judge timeout"), crash("judge timeout"), { score: 8, passed: true }];
    const out = await run(["01-a.md", "02-b.md"]);
    expect(out.kind).toBe("unjudged");
    if (out.kind !== "unjudged") return;
    expect(out.unjudgedReports.map((r) => r.scenarioPath)).toEqual(["01-a.md"]);
  });

  it("a real failure is reported as one, with the unjudged kept apart", async () => {
    fake.results = [{ score: 3, passed: false }, crash("x"), crash("x")];
    const out = await run(["01-a.md", "02-b.md"]);
    expect(out.kind).toBe("failures");
    if (out.kind !== "failures") return;
    expect(out.failedReports.map((r) => r.scenarioPath)).toEqual(["01-a.md"]);
    expect(out.unjudgedReports.map((r) => r.scenarioPath)).toEqual(["02-b.md"]);
  });

  it("an app that stops running mid-suite is the app failing, said with its exit", async () => {
    // The first scenario's scoring sees a live app; by the second it has exited.
    fake.results = [{ score: 8, passed: true, exitAfter: 1 }];
    const out = await run(["01-a.md", "02-b.md"]);
    expect(fake.calls).toBe(1);
    expect(out).toMatchObject({ kind: "error" });
    if (out.kind === "error") expect(out.reason).toContain("stopped running during scoring (exit code 1)");
    expect(fake.stopped).toBe(1);
  });
});

// A native Android app is installed on the emulator, not started as a server,
// and its scenarios are scored against the device it went on.
describe("scoreScenarioFiles: a native Android app", () => {
  it("installs it, scores each scenario on that emulator, and frees the emulator after", async () => {
    const { scoreScenario } = await import("./scorer.js");
    const { launchApp } = await import("./app-launcher.js");
    vi.mocked(scoreScenario).mockClear();
    vi.mocked(launchApp).mockClear();
    const android = { start: "", readyUrl: "", readyTimeoutMs: 5000, android: { apk: "app.apk", package: "com.x.app" } };
    const out = await scoreScenarioFiles({ projectDir: "/proj", launch: android, scenarioPaths: ["01-a.md", "02-b.md"] });
    expect(out.kind).toBe("proceed");
    expect(launchApp).not.toHaveBeenCalled();
    const launches = vi.mocked(scoreScenario).mock.calls.map((c) => (c[0] as { launch: { android?: { serial?: string } } }).launch.android?.serial);
    expect(launches).toEqual(["emulator-5554", "emulator-5554"]);
    expect(fake.stopped).toBe(1);
  });
});
