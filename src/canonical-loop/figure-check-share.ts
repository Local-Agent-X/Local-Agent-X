/**
 * The figures check's share of a session's spend: the backstop behind every
 * other bound on it.
 *
 * Each bound on the check covers one way it can spend too much: the file
 * fingerprint (a file is checked once per change), the per-turn pass cap and
 * the rate-limit pause (verification-pause.ts), the figure ledger (a figure is
 * sent out once per version of its file, figure-check-ledger.ts), the routine
 * sample (figure-inventory.ts). Overnight 2026-12-20 each held and the check
 * still cost more than the work it checked: 32 million input tokens across
 * 158 passes against 31 million for twenty simulation runs, through ways none
 * of them covered (a restart, a second session, passes cancelled in the
 * queue). This bound does not care which way: once a session's routine checks
 * have cost half of what its work did, it runs no more of them, and the note
 * says so. A check the user asks for is never held by it.
 *
 * Both sides are what the usage ledger recorded for the session (the check's
 * records are stamped by cost-recording.ts), so the share survives a restart.
 * Records written before the stamp count as work, which only lets more
 * checking through.
 */
import { getSessionFiguresCheckSplit } from "../cost-tracker.js";

/** The most of a session's work spend its routine figures checks may cost. */
export const MAX_FIGURES_CHECK_SHARE = 0.5;

/** Have this session's figures checks cost their share of its work? */
export function figuresCheckShareSpent(sessionId: string): boolean {
  const { check, work } = getSessionFiguresCheckSplit(sessionId);
  return check > 0 && check >= work * MAX_FIGURES_CHECK_SHARE;
}
