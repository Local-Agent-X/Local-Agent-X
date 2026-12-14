/**
 * The worker's own word that the chunk is not finished.
 *
 * A worker reports `blocked`, `partial` or done-when `unmet` through a typed
 * field of `chunk_report`: no prose is read to find it. That is a claim, not a
 * measurement, so it goes to whoever judges claims: the build's lead, or the
 * push-back advisor when the build has none (loop/handle-push-back.ts). They
 * decide whether it goes back to a worker, lands with a check owed, or waits
 * for the owner. Never a halt from here.
 *
 * A worker that reported nothing is not sent back for that: the review moves
 * on to what it measures (the build and tests, the held-out scenarios, the
 * skeptic).
 *
 * What this gate no longer does: guess from the wording of the note that
 * credentials are missing, that a deferral was the wrong call, or that "met"
 * was optimistic. Each of those guesses held a chunk on how a sentence was put.
 * Whether the done-when is met is what the scenarios and the skeptic judge.
 */

import { workerWords, type ChunkReport } from "./chunk-report.js";
import type { ClaimedRefusal } from "./claimed-refusals.js";
import type { GateFinding } from "./gates.js";

/** `unshown`: refusals the worker reported that no call in its run shows
 *  (claimed-refusals.ts); `report.machineBlocked` holds the ones that do. */
export function gateDoneWhen(report: ChunkReport, unshown: readonly ClaimedRefusal[] = []): GateFinding | null {
  if (!report.reported) return null;
  // A worker that met its done-when and still says partial is waiting on what
  // the engine does next: the build check, the skeptic, the held-out judge.
  // label-check-sol's chunk 1 worker had run the app on an emulator and passed
  // every check, then reported partial because it could not "dispatch a
  // skeptic"; that push-back spent the chunk's last fix round (2026-11-24).
  const metButPartial = report.status === "partial" && report.doneWhen === "met";
  const stopped = report.status === "blocked" || (report.status === "partial" && !metButPartial) || report.doneWhen === "unmet";
  if (!stopped) return null;
  const said = `The worker reports ${report.status}, done-when ${report.doneWhen}`;

  // What this machine refused is nobody's to fix in the build. The same
  // finding the build check raises when it sees a refusal itself, so it takes
  // the same road: the lead, or the owner when there is no lead. Only a
  // refusal its run shows counts (claimed-refusals.ts): a worker that misread
  // its own failure as the machine's would stop the build for someone who
  // can do nothing about it.
  const shown = report.machineBlocked;
  if (shown.length > 0) {
    const [first] = shown;
    return {
      gate: "build-refused", action: "push_back",
      refused: { command: first.check, what: `by the worker's account, ${first.reason}` },
      reasoning:
        `${said}, and says this machine refused to run: ` +
        `${shown.map((b) => `\`${b.check}\` (${b.reason})`).join("; ")}. ` +
        `No worker can change the machine.${workerWords(report)}`,
    };
  }
  if (unshown.length > 0) {
    return {
      gate: "done-when", action: "push_back",
      reasoning:
        `${said}, and says this machine refused ${unshown.map((b) => `\`${b.check}\``).join(", ")}, ` +
        `but no call in its run shows that command refused. Run it, read what it prints, and fix what is the code's; ` +
        `report a refusal only with the call that shows it.${workerWords(report)}`,
    };
  }
  return { gate: "done-when", action: "push_back", reasoning: `${said}: the chunk is not finished. ${STUCK_RECOVERY}${workerWords(report)}` };
}

/** What a worker that stopped short is sent back to do. Whether the chunk then
 *  needs the owner is the lead's or the advisor's call, never this gate's.
 *  A worker that lost its phone over ADB reported partial and the whole build
 *  halted for "user attention" (label-check-sol, 2026-11-24): what it needed
 *  was this. Missing credentials are covered here for every stopped worker,
 *  where a regex over its note used to decide whether to say so. */
const STUCK_RECOVERY =
  `Finish what can be done on this machine: the code, the tests, the build. ` +
  `What truly cannot run here (a phone or emulator that is not reachable, a third-party account this machine ` +
  `does not have) goes in chunk_report's launch_readiness with how to verify it, and done_when is "deferred". ` +
  `Missing third-party credentials are never a blocker: put plain, clearly fake placeholder values in the ` +
  `framework's local env file (low-entropy words like "placeholder-anon-key", never a realistic-looking token), ` +
  `make the build and dev boot succeed without the real service, and list each real credential's setup in ` +
  `launch_readiness, naming the exact variables. A command this machine itself refuses to run with no way around ` +
  `it (an operating-system or Application Control block) goes in machine_blocked with what it printed; a command ` +
  `that timed out or failed, or a refusal that names another way (the write tool, http_request), is yours to ` +
  `solve, not the owner's. A design choice the spec's ` +
  `look-and-feel rules leave open (a colour, a label, spacing) is yours: take the option that meets every stated ` +
  `rule and stays closest to what the owner described, and say what you chose in note. A product scope, money ` +
  `or risk question only the owner can answer goes in owner_question, and you build the safest option meanwhile.`;
