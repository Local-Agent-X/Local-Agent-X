import { describe, it, expect } from "vitest";
import { finishedRunFailure, judgeFinishedRun, looksLikeEmptyOrErrorOnly, NOTHING_CHANGED_NOTE, type FinishedRunFacts } from "./result-guard.js";
import { REPORT_WORDS } from "./report-words.test-helper.js";

/** Every combination of what the harness can know of a finished run. */
const ALL_FACTS: FinishedRunFacts[] = [null, "the run was cancelled"].flatMap((shortfall) =>
  [true, false].flatMap((committedWork) =>
    [true, false].map((canCommit) => ({ shortfall, committedWork, canCommit }))));

const REPORTS = REPORT_WORDS;

describe("judgeFinishedRun", () => {
  it("fails a run that did not finish, and says why ahead of what it wrote", () => {
    const v = judgeFinishedRun({ shortfall: "the run was cancelled", committedWork: true, canCommit: true }, "Half a report.");
    expect(v).toMatchObject({ success: false, result: "[Agent did not finish: the run was cancelled]\n\nHalf a report." });
  });

  it("fails a run that changed nothing and wrote nothing, and not one whose change is its receipt", () => {
    expect(judgeFinishedRun({ shortfall: null, committedWork: false, canCommit: true }, "").success).toBe(false);
    expect(judgeFinishedRun({ shortfall: null, committedWork: false, canCommit: false }, "[Agent timed out]").success).toBe(false);
    expect(judgeFinishedRun({ shortfall: null, committedWork: true, canCommit: true }, "")).toEqual({ success: true, result: "" });
  });

  // The class, not the case: a worker's report was read for words twice
  // (2026-12-12, 2026-12-23) and a correct run marked failed each time.
  it("never fails a run that ended on its own for anything its report says", () => {
    for (const facts of ALL_FACTS.filter((f) => f.shortfall === null)) {
      for (const report of REPORTS) {
        const v = judgeFinishedRun(facts, report);
        expect(v.success, `${JSON.stringify(facts)} :: ${report.slice(0, 60)}`).toBe(true);
        expect(v.result.startsWith(report), "the report reaches its reader whole and first").toBe(true);
      }
    }
  });

  it("gives every report the same verdict under the same facts", () => {
    for (const facts of ALL_FACTS) {
      const verdicts = new Set(REPORTS.map((report) => judgeFinishedRun(facts, report).success));
      expect(verdicts.size, JSON.stringify(facts)).toBe(1);
    }
  });

  it("states that nothing changed after the report of a run that could have changed something, whatever the report says", () => {
    for (const report of REPORTS) {
      expect(judgeFinishedRun({ shortfall: null, committedWork: false, canCommit: true }, report).result).toBe(`${report}\n\n${NOTHING_CHANGED_NOTE}`);
      // A run whose tools cannot write (a read-only reviewer) has nothing to be contradicted on.
      expect(judgeFinishedRun({ shortfall: null, committedWork: false, canCommit: false }, report).result).toBe(report);
      expect(judgeFinishedRun({ shortfall: null, committedWork: true, canCommit: true }, report).result).toBe(report);
    }
  });
});

describe("a run whose calls were held for the user's yes", () => {
  it("ends as it ended, with the held calls named beside the report, whatever the report says", () => {
    for (const report of REPORTS) {
      const verdict = judgeFinishedRun({ shortfall: null, committedWork: true, canCommit: true, parkedCalls: ["email_send", "http_request", "email_send"] }, report);
      expect(verdict.success).toBe(true);
      expect(verdict.result.startsWith(`${report}\n\n[The run's record: these calls did not run`)).toBe(true);
      expect(verdict.result).toContain("email_send (2), http_request");
    }
  });
});

describe("finishedRunFailure (the verdict every lane shares)", () => {
  it("names the two ways a finished run is not a success, and no other", () => {
    expect(finishedRunFailure({ shortfall: "the run was cancelled", committedWork: true }, "A full report.")).toEqual({ kind: "unfinished", why: "the run was cancelled" });
    expect(finishedRunFailure({ shortfall: null, committedWork: false }, "  ")).toEqual({ kind: "nothing-to-show", why: "empty output" });
    expect(finishedRunFailure({ shortfall: null, committedWork: true }, "")).toBeNull();
  });

  it("is the same for every report under the same facts", () => {
    for (const shortfall of [null, "the run failed: transport_error"]) {
      for (const committedWork of [true, false]) {
        const kinds = new Set(REPORT_WORDS.map((report) => finishedRunFailure({ shortfall, committedWork }, report)?.kind ?? "success"));
        expect([...kinds], `${shortfall} / ${committedWork}`).toEqual([shortfall ? "unfinished" : "success"]);
      }
    }
  });
});

describe("looksLikeEmptyOrErrorOnly", () => {
  it("flags empty output", () => {
    expect(looksLikeEmptyOrErrorOnly("").isEmptyOrErrorOnly).toBe(true);
    expect(looksLikeEmptyOrErrorOnly("   \n  ").isEmptyOrErrorOnly).toBe(true);
  });

  it("flags a status-marker-only result with no body", () => {
    const v = looksLikeEmptyOrErrorOnly("[Agent timed out]");
    expect(v.isEmptyOrErrorOnly).toBe(true);
    expect(v.reason).toMatch(/status marker/);
  });

  it("does not flag a status marker followed by a real body", () => {
    const v = looksLikeEmptyOrErrorOnly("[Agent timed out]\n\nHere is what I found before timing out: ...");
    expect(v.isEmptyOrErrorOnly).toBe(false);
  });

  it("does not flag a normal report", () => {
    const v = looksLikeEmptyOrErrorOnly("Completed the analysis. Revenue grew 12% QoQ.");
    expect(v.isEmptyOrErrorOnly).toBe(false);
  });
});
