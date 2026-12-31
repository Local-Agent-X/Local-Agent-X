/**
 * How a finished run is judged, a spawned agent's or a scheduled job's: on
 * what the harness knows of it, never on the words of its report.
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
 * Scheduled jobs had the same kind of gate (cron/output-validation.ts, gone):
 * refusal phrases, "saved to x.md", a 100-character floor and the share of the
 * prompt's words found in the report. On the machine it was measured on it
 * failed four reports in its life, and two of the last three were the one-line
 * status the job's own prompt asked for, failed as "off-topic".
 *
 * What the first check was for, a model saying it saved a file it never
 * wrote, is still answered, with the fact instead of a guess: a run that could
 * have changed something and did not has NOTHING_CHANGED_NOTE after its
 * report, and whoever reads the report reads that beside it.
 */

import { parkedCallsNote } from "../canonical-loop/public/parked-calls.js";

/** What the harness knows of a run that has ended. Nothing here is read from the report's wording. */
export interface FinishedRunFacts {
  /** Why it did not finish (cancelled, failed, stopped at its step limit); null when it ended on its own. */
  shortfall: string | null;
  /** One of its tool calls landed a change (the canonical runner's ledger, AgentTurn.committedWork). */
  committedWork: boolean;
  /** A tool it holds, or may load, can change something (committing-tool-check.ts toolCanCommitWork). */
  canCommit: boolean;
  /** The tools of its calls that were held for the user's yes and never ran (AgentTurn.parkedCalls). */
  parkedCalls?: readonly string[];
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

/** Why a run that has ended is not a success. */
export type FinishedRunFailure =
  /** It was cancelled, failed, or stopped at its step limit. */
  | { kind: "unfinished"; why: string }
  /** It ended on its own, changed nothing and wrote nothing usable. */
  | { kind: "nothing-to-show"; why: string };

/**
 * Why a run that has ended is not a success, or null when it is one. THE
 * verdict: every lane that turns a finished run and its report into an
 * outcome asks here (a spawned agent's run below, a scheduled job's in
 * cron/mission-report.ts) and adds no judgement of its own. It reads the
 * facts and whether there is a report at all, so two runs with the same facts
 * get the same answer whatever their reports say; report-words.test-helper.ts
 * is the corpus each lane's test holds that over.
 */
export function finishedRunFailure(facts: Pick<FinishedRunFacts, "shortfall" | "committedWork">, report: string): FinishedRunFailure | null {
  if (facts.shortfall) return { kind: "unfinished", why: facts.shortfall };
  // Asked only of a run that changed nothing, so one that wrote its file and
  // returned no prose is not failed for it: the change is its own receipt.
  if (facts.committedWork) return null;
  const empty = looksLikeEmptyOrErrorOnly(report);
  return empty.isEmptyOrErrorOnly ? { kind: "nothing-to-show", why: empty.reason ?? "empty output" } : null;
}

/** A spawned agent's finished run as its spawner hears of it: the verdict
 *  above, and the report with what the harness adds in brackets. */
export function judgeFinishedRun(facts: FinishedRunFacts, report: string): FinishedRunVerdict {
  const failure = finishedRunFailure(facts, report);
  const body = report ? `\n\n${report}` : "";
  if (failure?.kind === "unfinished") return { success: false, why: `did not finish: ${failure.why}`, result: `[Agent did not finish: ${failure.why}]${body}` };
  if (failure) return { success: false, why: `${failure.why} and no committed work`, result: `[Agent finished with no usable output (${failure.why}) and committed no work]${body}` };
  const notes = [parkedCallsNote(facts.parkedCalls ?? []), facts.canCommit && !facts.committedWork ? NOTHING_CHANGED_NOTE : ""].filter(Boolean);
  return { success: true, result: [report, ...notes].join("\n\n") };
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
