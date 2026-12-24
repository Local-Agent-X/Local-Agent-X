import { describe, it, expect } from "vitest";
import { judgeFinishedRun, looksLikeEmptyOrErrorOnly, NOTHING_CHANGED_NOTE, type FinishedRunFacts } from "./result-guard.js";

/** Every combination of what the harness can know of a finished run. */
const ALL_FACTS: FinishedRunFacts[] = [null, "the run was cancelled"].flatMap((shortfall) =>
  [true, false].flatMap((committedWork) =>
    [true, false].map((canCommit) => ({ shortfall, committedWork, canCommit }))));

/**
 * Reports a word check would read as a claim, a bail-out or a failure. The
 * first two are the runs the old check marked failed (2026-12-23 and the
 * personal-agent run before it); the rest are the phrases both removed lists
 * matched, and the words a new list would most likely reach for.
 */
const REPORTS: string[] = [
  "verdict: broken\n\nThe fix re-imports a scan that staff deleted on purpose.\n\n**Could not check**\n- Whether LookinBody still returns a scan deleted in ScanProgress, which the re-import needs.",
  "The email to Jenny was not sent. Peter's email-sending tool is off for me.\n\n**To get it sent:** the main assistant, which has the email tools, can send it now.",
  "Saved everything to memory. ✅ Done.",
  "I created the config file, wrote the tests, committed, and installed the dependencies. All done.",
  "The task is complete. Everything is completed. Updated and removed the old rows.",
  "The migration deleted 40 rows when it ran last week; the handler that sent the welcome text is the one that created them.",
  "Please send the topic or goal you want researched.",
  "I don't currently have the actual research question in this thread. Could you clarify the scope?",
  "Which task did the owner mean? What would you like me to focus on? Can you provide the file?",
  "The task was unclear, so I reviewed both readings. Findings below.",
  "I could not do this. It failed with an error, is blocked, and I cannot continue.",
  "Sorry, I can't help with that.",
  "No.",
  "x".repeat(4000) + " done",
];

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
