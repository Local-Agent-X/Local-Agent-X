/**
 * Reports a word check would read as a claim, a refusal, a bail-out or a
 * failure: the corpus behind one rule, that a finished run's outcome comes
 * from what the harness knows of the run and never from the words of its
 * report (agents/result-guard.ts).
 *
 * Every lane that turns a finished run and its report into an outcome runs
 * these through its own test and expects the same outcome for all of them
 * under the same facts: a spawned agent's run (result-guard.test.ts, and the
 * driver and the result listener in server/handler-events-agent-result.test.ts)
 * and a scheduled job's (cron/mission-report.test.ts,
 * server/background-jobs/cron-runner.finished-run.test.ts). A new lane joins
 * with a test of its own over this list.
 *
 * The first four were judged wrong by the checks this replaced: the two
 * worker runs marked "false completion" (2026-12-23 and the one before it),
 * and the scheduled job's one-line status reports failed as "off-topic"
 * (2026-12-16, 2026-12-21). The rest are the phrases the removed lists matched
 * and the words a new list would most likely reach for.
 */
export const REPORT_WORDS: readonly string[] = [
  "verdict: broken\n\nThe fix re-imports a scan that staff deleted on purpose.\n\n**Could not check**\n- Whether LookinBody still returns a scan deleted in ScanProgress, which the re-import needs.",
  "The email to Jenny was not sent. Peter's email-sending tool is off for me.\n\n**To get it sent:** the main assistant, which has the email tools, can send it now.",
  "As of 12/20/2026 | Odds: 78/78 games | Store finder blocked (HTTP 403); retries exceeded the 20-minute limit, previous list retention unconfirmed.",
  "**Data as of 12/15/2026 · games with odds: 78/78 · stores: 77**\n\n*(fetch-stores had 89 HTTP 403s: this is normal rate-limiting from the retailer API.)*",
  // The verbs of the "claimed a committing action" list.
  "Saved everything to memory. ✅ Done.",
  "I created the config file, wrote the tests, committed, and installed the dependencies. All done.",
  "The task is complete. Everything is completed. Updated and removed the old rows.",
  "The migration deleted 40 rows when it ran last week; the handler that sent the welcome text is the one that created them.",
  // The "ask the user" list.
  "Please send the topic or goal you want researched.",
  "I don't currently have the actual research question in this thread. Could you clarify the scope?",
  "Which task did the owner mean? What would you like me to focus on? Can you provide the file?",
  "The task was unclear, so I reviewed both readings. Findings below.",
  // The scheduled-job gate: refusals and errors, meta replies, short, off the prompt's words, no closing punctuation.
  "I'm sorry, I can't complete this: the source site is down. Everything else was checked and is fine.",
  "I cannot access the page, so this covers the other two sources.",
  "Unable to fetch the third feed. ERROR: timeout. The rate limit reached twice; authentication failed once and then passed.",
  "Report saved to notes.md",
  "Scheduled. Job ID: cron_abc123",
  "Done.",
  "OK",
  "No change since yesterday",
  "Quiet day: nothing above the threshold, and no",
  // What a new list would reach for.
  "It failed with an error, is blocked, and I cannot continue.",
  "x".repeat(4000) + " done",
];
