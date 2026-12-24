/**
 * How a spawned agent's finished run is judged: on what the harness knows of
 * it, never on the words of its report.
 *
 * The harness knows how the run stopped, whether it wrote any report at all,
 * and whether one of its tool calls changed anything. Those decide success.
 * What the report SAYS is the spawner's to read: it holds the brief, and it is
 * a model.
 *
 * Two checks used to read the report's last 500 characters for words and mark
 * the run failed on a match: a list of "I changed something" verbs (saved,
 * created, deleted, sent, done) for a run that changed nothing, and a list of
 * "ask the user" phrases (which task, could you provide). Every fire of the
 * first in the 30 days to 2026-12-23 was wrong (1,040 runs, 2 fires): a
 * read-only reviewer whose report described "a scan deleted in" the app under
 * review, and a run that reported an email "was not sent" and how "to get it
 * sent". A patch for negated phrases (2026-12-12) had fixed one wording; the
 * next wording failed the same way. A word list cannot tell a claim from a
 * description, so no word list decides here.
 *
 * What the first check was for, a model saying it saved a file it never
 * wrote, is still answered, with the fact instead of a guess: a run that could
 * have changed something and did not has NOTHING_CHANGED_NOTE after its
 * report, and whoever reads the report reads that beside it.
 */

/** What the harness knows of a run that has ended. Nothing here is read from the report's wording. */
export interface FinishedRunFacts {
  /** Why it did not finish (cancelled, failed, stopped at its step limit); null when it ended on its own. */
  shortfall: string | null;
  /** One of its tool calls landed a change (the canonical runner's ledger, AgentTurn.committedWork). */
  committedWork: boolean;
  /** A tool it holds, or may load, can change something (committing-tool-check.ts toolCanCommitWork). */
  canCommit: boolean;
}

export interface FinishedRunVerdict {
  success: boolean;
  /** The report as its reader gets it: the run's own words whole, with what the harness adds in brackets. */
  result: string;
  /** Why the run is not a success, for the log. */
  why?: string;
}

/**
 * After the report of a run that could have changed something and changed
 * nothing. True of every run it is added to, whatever the report says, and it
 * leaves the reading to the reader: a research answer loses nothing by it, and
 * a report that says a file was saved is contradicted by it.
 */
export const NOTHING_CHANGED_NOTE = "[The run's record: none of its tool calls wrote a file, ran a command or sent anything. If the report says something was saved, changed or sent, this run did not do it.]";

/**
 * Whether a finished run succeeded, and the report its reader gets.
 * `success` is a function of the facts and of whether there is a report at
 * all; two runs with the same facts and any two reports get the same verdict
 * (result-guard.test.ts holds that over the phrases the old checks matched).
 */
export function judgeFinishedRun(facts: FinishedRunFacts, report: string): FinishedRunVerdict {
  if (facts.shortfall) {
    return { success: false, why: `did not finish: ${facts.shortfall}`, result: `[Agent did not finish: ${facts.shortfall}]${report ? `\n\n${report}` : ""}` };
  }
  if (facts.committedWork) return { success: true, result: report };
  // Nothing changed and nothing usable written: the run has nothing to show.
  // Asked only of a run that changed nothing, so one that wrote its file and
  // returned no prose is not failed for it: the change is its own receipt.
  const empty = looksLikeEmptyOrErrorOnly(report);
  if (empty.isEmptyOrErrorOnly) {
    return { success: false, why: `${empty.reason} and no committed work`, result: `[Agent finished with no usable output (${empty.reason}) and committed no work]${report ? `\n\n${report}` : ""}` };
  }
  return { success: true, result: facts.canCommit ? `${report}\n\n${NOTHING_CHANGED_NOTE}` : report };
}

export interface EmptyOutputVerdict {
  isEmptyOrErrorOnly: boolean;
  /** Why the output was flagged, stored on the run record. */
  reason?: string;
}

/**
 * Returns whether the result is empty or consists solely of a runner-prepended
 * status marker with no substantive body — i.e. the agent finished but produced
 * nothing a user can use.
 *
 * Deterministic, no LLM: strips a SINGLE leading "[bracketed status]" marker
 * (the shapes the runner emits — "[Agent timed out]", "[Merge failed: ...]")
 * and checks whether any body text remains. Callers gate this on
 * `!committedWork` so a silent-but-effective run (wrote a file, returned no
 * prose) is never misflagged — the committed mutation is its own receipt.
 */
export function looksLikeEmptyOrErrorOnly(result: string): EmptyOutputVerdict {
  if (typeof result !== "string" || result.trim().length === 0) {
    return { isEmptyOrErrorOnly: true, reason: "empty output" };
  }
  const stripped = result.trim().replace(/^\[[^\]]*\]\s*/, "").trim();
  if (stripped.length === 0) {
    return { isEmptyOrErrorOnly: true, reason: "status marker only, no body" };
  }
  return { isEmptyOrErrorOnly: false };
}
