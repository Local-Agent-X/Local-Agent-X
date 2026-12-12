import { describe, it, expect } from "vitest";
import {
  looksLikeClarificationRequest,
  looksLikeUnsubstantiatedCompletion,
  looksLikeEmptyOrErrorOnly,
} from "./result-guard.js";

describe("looksLikeUnsubstantiatedCompletion", () => {
  it("fires on a committing claim with no committed work", () => {
    const v = looksLikeUnsubstantiatedCompletion("Saved everything to memory. ✅ Done.", false);
    expect(v.isUnsubstantiated).toBe(true);
    expect(v.matchedPhrase).toBeTruthy();
  });

  it("never fires when committedWork is true", () => {
    const v = looksLikeUnsubstantiatedCompletion("Saved everything to memory. ✅ Done.", true);
    expect(v.isUnsubstantiated).toBe(false);
  });

  it("does not fire on a research/recommendation report with no committing verb", () => {
    const v = looksLikeUnsubstantiatedCompletion(
      "...based on this analysis I recommend X.",
      false,
    );
    expect(v.isUnsubstantiated).toBe(false);
  });

  it("does not throw or fire on empty input", () => {
    const v = looksLikeUnsubstantiatedCompletion("", false);
    expect(v.isUnsubstantiated).toBe(false);
  });

  // 2026-12-12: a worker told to change nothing reported honestly that it
  // changed nothing, and was marked a false completion.
  it("does not count work reported as not done", () => {
    for (const report of [
      "Nothing in the repo was changed: no edits, commits or branches. Nothing was installed.",
      "**Not done:** all four parts of the task, and there are no before/after numbers.",
      "- No files were created or deleted.\n- The task is not complete.",
      "I couldn't save the file, so nothing was written.",
    ]) {
      expect(looksLikeUnsubstantiatedCompletion(report, false), report).toEqual({ isUnsubstantiated: false });
    }
  });

  it("does not count words inside quoted errors, commands or code", () => {
    const report = "Step 1 was refused. The exact error:\n```\nBLOCKED: the package could not be installed; nothing was saved\n```\n"
      + "It also printed `npm ERR! installed 0 packages` and said \"update completed with errors\". Stopping here.";
    expect(looksLikeUnsubstantiatedCompletion(report, false).isUnsubstantiated).toBe(false);
  });

  it("still catches an affirmative claim beside a denial or a quote", () => {
    expect(looksLikeUnsubstantiatedCompletion("I created the config file, but didn't run the tests.", false))
      .toEqual({ isUnsubstantiated: true, matchedPhrase: "created" });
    expect(looksLikeUnsubstantiatedCompletion("Ran `ls`. Nothing failed. All done.", false).isUnsubstantiated).toBe(true);
    expect(looksLikeUnsubstantiatedCompletion("error text ends here\n```\nInstalled the dependencies.", false).isUnsubstantiated).toBe(true);
  });
});

describe("looksLikeClarificationRequest", () => {
  it("still flags clarification asks", () => {
    const v = looksLikeClarificationRequest("Please send the topic.");
    expect(v.isClarificationRequest).toBe(true);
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
