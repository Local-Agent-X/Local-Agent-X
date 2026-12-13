/**
 * The completion-gate CONTRACT — the surface every gate implements and the
 * chain runner consumes: what a gate reads about the turn, what it hands back,
 * the shared CONTINUE verdict, and the fire a gate names for its own effect.
 *
 * Pure extraction from decide-outcome-gates.ts, as decide-outcome-run-gates.ts
 * and empty-turn-termination.ts were from decide-outcome.ts.
 *
 * This is the LEAF of the gate module graph: it imports no gate and no table
 * (only nudges.js, the seam every gate's note is written through),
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
import { appendNudgeAsUserMessage } from "./nudges.js";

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
 * An observed gate writes its own note. An inferred gate cannot: it exists
 * only through `inferredGate`, which takes a `ReadingNote`, and `readingNote`
 * is the one function that makes one. So the words around a model's reading
 * are written here, from the declaration: it reaches the working model as a
 * reading that can be wrong, never as a result.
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

declare const READING: unique symbol;
/** A note carrying a model's reading of the work. Only `readingNote` makes one. */
export type ReadingNote = string & { readonly [READING]: true };

export interface GateReading {
  /** Who read the work and what they were shown, in a sentence or two. What
   *  the reader was NOT shown belongs here: it is what lets the working model
   *  tell a real miss from a reader that could not see. */
  basis: string;
  /** What the reader concluded, or the output of the check it wrote. */
  finding: string;
}

/**
 * The note an inferred finding reaches the model in. It says a model read the
 * work and can be wrong, makes "nothing to change" a complete answer, and asks
 * for every point to be settled by something shown, so a real miss cannot be
 * waved off with a statement either.
 */
export function readingNote(reading: GateReading): ReadingNote {
  return (
    `${reading.basis.trim()} This is a model's reading of your work, not a result the harness ` +
    `observed, and it can be wrong about work that is correct.\n\n${reading.finding.trim()}\n\n` +
    `Settle each point with something you can show: run the case, or open the file and point to ` +
    `the line. If a point is real, fix it. If it is not, change nothing for it and show why: the ` +
    `command you ran and its output, or the file and line. That is a complete answer. A statement ` +
    `with nothing shown does not settle a point, and neither does changing working code to agree ` +
    `with the reading.`
  ) as ReadingNote;
}

declare const INFERRED: unique symbol;
type Evaluate<Out> = (ctx: CompletionGateContext) => Out;

/** A named completion gate. `evaluate` runs only while terminalReason is still
 *  "done" — the runner short-circuits the chain on the first reopen. An
 *  inferred gate carries a mark no object literal can supply, so the only way
 *  to one is `inferredGate`. */
export type CompletionGate =
  | { name: string; evidence: "observed"; evaluate: Evaluate<CompletionGateOutput | Promise<CompletionGateOutput>> }
  | { name: string; evidence: "inferred"; evaluate: Evaluate<Promise<CompletionGateOutput>>; readonly [INFERRED]: true };

export const CONTINUE: CompletionGateOutput = { reopen: false };

/**
 * The only way to make an inferred gate. `read` does the gate's work and hands
 * back the reading to put to the model, or null when there is none. The turn
 * re-opens for the model to answer it; a reading the nudge budget refuses is
 * not written, so it re-opens nothing.
 */
export function inferredGate(
  name: string,
  read: (ctx: CompletionGateContext) => Promise<ReadingNote | null>,
): CompletionGate {
  return {
    name,
    evidence: "inferred",
    async evaluate(ctx) {
      const note = await read(ctx);
      if (!note) return CONTINUE;
      if (!appendNudgeAsUserMessage(ctx.op.id, ctx.turnIdx + 1, note, gateSource(name, "nudge"))) return CONTINUE;
      return { reopen: true };
    },
  } as CompletionGate;
}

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
