/**
 * The completion-gate CONTRACT — the surface every gate implements and the
 * chain runner consumes: what a gate reads about the turn, what it hands back,
 * the shared CONTINUE verdict, and the fire a gate names for its own effect.
 *
 * Pure extraction from decide-outcome-gates.ts, as decide-outcome-run-gates.ts
 * and empty-turn-termination.ts were from decide-outcome.ts.
 *
 * This is the LEAF of the gate module graph: it imports no gate and no table,
 * and nothing at all at run time (decide-outcome-gate-evidence.ts makes the
 * gates and writes their notes, from the words declared here),
 * so the gate-definition modules can depend on it while decide-outcome-gates.ts
 * depends on THEM — no import cycle, and no gate object in TDZ if a definition
 * module is ever the entry point. decide-outcome-gates.ts re-exports every type
 * declared here, so the public import path for the contract is unchanged.
 *
 * Nothing here changed in the split: the same declarations, in the same order,
 * that stood at the top of decide-outcome-gates.ts.
 */
import type { Op } from "../../ops/types.js";
import type { ToolCall } from "../contract-types.js";
import type { GuardFire } from "./guard-fire.js";
import type { GuardOutcome, ToolCallSummary } from "../types.js";

/** Everything a completion gate reads about the turn under decision. */
export interface CompletionGateContext {
  op: Op;
  turnIdx: number;
  toolCalls: ToolCall[];
  /** The turn's final user-facing assistant text — for gates that judge what
   *  the model SAID, not just what it did. Existing gates ignore it. */
  assistantText: string;
  /** Aborts when the op is cancelled (runCompletionGates sets it). A gate
   *  that spawns or calls a model passes it on, so a Stop never waits on it. */
  signal?: AbortSignal;
  /** This turn's tool results, in call order (the failed-call gate reads the last). */
  toolSummary?: ToolCallSummary[];
}

/** A gate's terminal message paired with the fire appending it earns. */
export interface GateHonestTerminal {
  text: string;
  fire: GuardFire;
}

export interface CompletionGateOutput {
  /** True → veto the terminal: the runner sets terminalReason=null and stops. */
  reopen: boolean;
  /**
   * Build-verify's held green confirmation, surfaced only when the op truly
   * ends this turn (build-verify is the sole gate that produces it). Other
   * gates leave it undefined.
   *
   * SOLE PRODUCER IS LOAD-BEARING: terminal-epilogue.ts names the fire this
   * confirmation earns `build-verify` at the append, since a plain string
   * cannot carry its firer the way `honestTerminal` does. A second gate
   * setting this field would file its terminal under build-verify's name.
   */
  buildVerifyConfirmation?: string;
  /**
   * A gate-authored, user-facing terminal message for a turn the gate LETS
   * end (reopen:false) but must not end silently — decide-outcome appends it
   * as the turn's assistant message via the same helper the empty-turn
   * terminator uses, AFTER the chain settles and only if the turn actually
   * stays "done" (a later gate's reopen discards it). Produced today only by
   * unresolved-tool-intent's second fire.
   *
   * The `fire` rides WITH the text: a gate must not predict its own effect, so
   * it names the fire its terminal would earn and only the code that actually
   * appends the text contributes it. One value, so the two cannot drift.
   */
  honestTerminal?: GateHonestTerminal;
  /**
   * The fire a SILENT reopen earns — set only by a gate that vetoes the
   * terminal without appending anything for the model to read (late-inject).
   * A gate that re-opens by NUDGING leaves this undefined: its row is already
   * written by appendNudgeAsUserMessage, and a `reopen` beside it would count
   * one landed message twice.
   *
   * Named, not minted, for the same reason `honestTerminal` is: the veto's
   * whole effect is an in-memory `terminalReason = null` on its way to a
   * commitTurn that driveTurn's cancel bail can still skip, and a fire recorded
   * inside `evaluate` is a durable claim about a turn that may never exist. The
   * runner banks it into `DecideOutcomeResult.earnedFires` — and only under
   * `reopen`, so the fire cannot outlive the effect it names.
   */
  reopenFire?: GuardFire;
}

/**
 * What a gate's finding rests on. Every gate declares one, and the declaration
 * decides what the gate is able to say.
 *
 *   observed  The harness ran or read something and the result needs no model
 *             to interpret it: a compiler's exit, an error the page threw, a
 *             tool result's status, the open-steps list, the inject queue.
 *   inferred  A model stands between the work and the finding: it wrote the
 *             check that ran, read the diff, or scored a screenshot. A check a
 *             model wrote stays inferred when the harness executes it: the run
 *             shows that the check and the code disagree, not which is wrong.
 *
 * Neither kind is a label the gate picks for itself, and neither kind writes
 * its own note (decide-outcome-gate-evidence.ts makes the gates and is the one
 * place a note is written):
 *
 *   observed  has to be SHOWN. The table watches the gate's body and counts
 *             every model asked while it ran. One ask and nothing the body
 *             found is used. The gate also names what the harness read, from
 *             the closed list OBSERVED.
 *   inferred  hands over facts, never prose: which reader (READERS, closed)
 *             and what it raised (`Raised`). Every other word of the note is
 *             written below, from the declaration, so a reading reaches the
 *             working model as a reading that can be wrong, never as a result.
 *
 * Scoreboard 2026-12-11: a completion check sent work back nine times, all
 * nine inferred, each worded as a result ("FAILED against your code", "This is
 * a behavioral bug", "UNMET"), all on the local model that was also the judge
 * (a frontier model that proved its work skips these checks,
 * finishing-checks.ts), and every task was already passing. Told so, the model
 * changed a correct `id: number` to a string to agree with a check that had
 * guessed the type, and reformatted a function a rename task never asked about.
 */
export type GateEvidence = "observed" | "inferred";

/** What the harness itself ran or read, for a gate declared observed. Closed:
 *  a new kind of observation is added here, where it is reviewed. */
export const OBSERVED = {
  "page-errors": "errors the app's page reported after it loaded",
  "command-exit": "the exit and output of the project's build, type-check or tests, run by the harness, or the language service's diagnostics",
  "import-graph": "which modules import which, resolved by the compiler",
  "final-text": "the turn's final text",
  "tool-results": "the status of the turn's tool calls",
  "step-list": "the op's own list of open steps",
  "inject-queue": "the session's queue of user follow-ups",
  "step-record": "the op's own steps: which one read a mid-turn message, how the one before it ended, and what each changed",
  "app-files": "the app's files on disk and the dev-server registry",
} as const;
export type Observed = keyof typeof OBSERVED;

const CAN_BE_WRONG =
  "This is a model's reading of your work, not a result the harness observed, and it can be wrong about work that is correct.";
const TAIL = "A statement with nothing shown does not settle a point, and neither does changing working code to agree with the reading.";
/** Nothing ran: a point is settled by anything shown, a run or a line. */
const SHOW =
  `Settle each point with something you can show: run the case, or open the file and point to the line. If a point is real, fix it. ` +
  `If it is not, change nothing for it and show why: the command you ran and its output, or the file and line. That is a complete answer. ${TAIL}`;
/** The harness ran a check and it exited non-zero: only a run answers it. */
const RUN =
  `You must run it: run the case this output describes against your code yourself, and show the command you ran and its output. ` +
  `If a point is real, fix it. If it is not, change nothing for it and show why: the command you ran, its output, and the task text that ` +
  `output matches. That is a complete answer. A quote alone does not settle a failing check, and neither does pointing to a line of your ` +
  `code: a check that ran and exited non-zero is answered by a run. ${TAIL}`;

/**
 * The models that read finished work, and every word a note says about one:
 * who read, what it was shown, what it was not shown (what lets the working
 * model tell a real miss from a reader that could not see), and what settles
 * the points. A gate names its reader; it cannot word one.
 */
export const READERS = {
  "check-author": {
    read:
      "An acceptance check that a model wrote from the task description, without seeing your code, was run against your code and " +
      "exited non-zero. Its calls and its expected values are that model's guess at what the task requires. The script is already " +
      "deleted, so there is no test file to edit.",
    raised: "Its output:",
    settle: RUN,
  },
  "request-auditor": {
    read:
      "A model re-read your original request with fresh eyes against the changes it was shown: a git diff of the files you edited, " +
      "or the contents of the first few where there is no repository. It saw no conversation, no command you ran, and no file outside those.",
    raised: "It lists these requested items as not visible in what it was shown:",
    settle: SHOW,
  },
  "regression-auditor": {
    read:
      "A second fresh-eyes pass by a model read the changes it was shown (a git diff of the files you edited, or their contents where " +
      "there is no repository) for regressions the request never mentioned. It saw no conversation and ran nothing, and where it read " +
      "whole files it could not tell your change from code that was already there.",
    raised: "It reports:",
    settle: SHOW,
  },
  "screenshot-judge": {
    read:
      "A vision model looked at one screenshot of your app's rendered page, judged whether it looks broken, and scored its visual " +
      "design from 0 (crude or unstyled) to 5 (polished and intentional). It saw the picture, not the code or the page in use. " +
      "This is NOT a runtime error the page reported: it is what that model made of the picture.",
    raised: "It raised:",
    settle: SHOW,
  },
  "figure-checker": {
    read: "A model compared the figures in your deliverable with the sources it could open.",
    raised: "It reports:",
    settle: SHOW,
  },
} as const;
export type Reader = keyof typeof READERS;

/** What a reader raised: the points it listed, the output of the check it
 *  wrote, or both. Facts only: the note around them is not the gate's to write. */
export interface Raised {
  points?: readonly string[];
  output?: string;
}

/**
 * The note a model's reading reaches the working model in, or null when the
 * reader raised nothing. It says who read and that they can be wrong, makes
 * "nothing to change" a complete answer, and asks for every point to be settled
 * by something shown, so a real miss cannot be waved off with a statement
 * either. What the reader raised stays inside its own list or fence: a point
 * is one line under the reader's name, and output cannot close its fence.
 */
export function readingNote(reader: Reader, raised: Raised): string | null {
  // Shape-checked, not trusted: an `any` handed over as Raised is read as
  // nothing raised, never thrown on and never passed through as prose.
  const listed: readonly unknown[] = Array.isArray(raised?.points) ? raised.points : [];
  const points = listed.map((p) => String(p).replace(/\s+/g, " ").trim()).filter(Boolean).map((p) => `- ${p}`);
  const output = typeof raised?.output === "string" ? raised.output.trim() : "";
  const body = [...(points.length ? [points.join("\n")] : []), ...(output ? ["```\n" + output.replaceAll("```", "'''") + "\n```"] : [])];
  if (body.length === 0) return null;
  const { read, raised: lead, settle } = READERS[reader];
  return `${read} ${CAN_BE_WRONG}\n\n${lead}\n\n${body.join("\n\n")}\n\n${settle}`;
}

/** What a check hands its gate (`raised`), beside the note the table will
 *  write from it (`nudge`, for logs and tests: the gate never sends it). */
export const reading = (reader: Reader, raised: Raised): { raised: Raised; nudge: string } =>
  ({ raised, nudge: readingNote(reader, raised) ?? "" });

/** The name the gate table runs a gate's body under, for the op it is judging
 *  (llm-dispatch/ask-watch.ts): what lets nudges.ts refuse a note written
 *  from inside that body. */
export const gateBodyScope = (opId: string): string => `completion-gate-body:${opId}`;

export const CONTINUE: CompletionGateOutput = { reopen: false };

/** A gate's fire is named for the gate itself. Unlike a middleware — whose
 *  verdict carries its own `reason` field — a completion gate has no separate
 *  reason string, so the gate name is both halves. A gate fire is as
 *  interesting as a middleware fire and is counted the same way.
 *
 *  `outcome` is NOT derivable from the gate — the same gate fires in two
 *  shapes (unresolved-tool-intent nudges on its first fire and authors an
 *  honest terminal on every later one), so each call site states which.
 *
 *  A nudge fire is banked HERE because appendNudgeAsUserMessage records it on
 *  the path that writes the row: it is already in op_messages, and neither a
 *  later reopen nor a cancel can un-write it. A fire describing THIS turn's
 *  TERMINAL has neither property — see `honestTerminal` above.
 *
 *  WHERE A GATE FIRE IS MINTED (guard-fire.ts carries the full ledger) follows
 *  one rule: at the branch when the effect is already spent there, on the
 *  earned-fire seam when it is still contingent. Spent → framework-serve's
 *  registered dev server (`repair`), render-verify's dropped runtime errors
 *  (`gave-up`), and every nudge, whose row appendNudgeAsUserMessage has already
 *  written. Contingent → this gate's honest terminal, which a later gate's
 *  reopen discards; build-verify's verifiedClean confirmation, whose append
 *  terminal-epilogue.ts decides after this chain on `!endedPartial`; and
 *  late-inject's silent reopen (`reopenFire` below), which is nothing but an
 *  in-memory flag until the turn commits. */
export const gateSource = (name: string, outcome: GuardOutcome): GuardFire => ({ name, reason: name, outcome });
