/**
 * How a completion gate is made, and the one place a gate's note is written.
 *
 * THE RULE: a completion finding reaches the working model as fact only when
 * no model was asked to get it. Anything a model had a hand in reaches it as a
 * reading that can be wrong, in words the gate did not write.
 *
 * A gate cannot say which it is; the table checks:
 *   - `observedGate` runs the body under a watch on the model seams
 *     (llm-dispatch/ask-watch.ts). A model asked while it ran, and nothing the
 *     body found is used.
 *   - `inferredGate` takes a reader and what it raised. The note is
 *     `readingNote`'s (decide-outcome-gate-contract.ts), every word of it.
 *   - A reading delivers only what its gate has not raised in this request
 *     (reading-answered.ts): the note says a shown answer is complete, so a
 *     point the agent has answered is not raised again.
 *   - Neither body can write to the op it is judging: nudges.ts refuses a note
 *     appended from inside one. `deliver` below runs after the body returned.
 *   - A gate is one of these two or it is not a gate: the class has a private
 *     constructor and a private field, so an object literal, a spread and a
 *     subclass do not type-check, and `gateTable` refuses anything else.
 */
import type { NoteLeadsTo } from "../../harness-text.js";
import { createLogger } from "../../logger.js";
import { watchModelAsks } from "../../llm-dispatch/ask-watch.js";
import { appendNudgeAsUserMessage } from "./nudges.js";
import { markRaised, notYetRaised } from "./reading-answered.js";
import {
  CONTINUE,
  OBSERVED,
  READERS,
  gateBodyScope,
  gateSource,
  readingNote,
  type CompletionGateContext,
  type CompletionGateOutput,
  type GateEvidence,
  type Observed,
  type Raised,
  type Reader,
} from "./decide-outcome-gate-contract.js";

const logger = createLogger("canonical-loop.completion-gates");

/** What an observed gate's body hands back: what the chain should do, or the
 *  note the working model should read. The table writes the note. */
export type GateBodyOutput = CompletionGateOutput | { note: string; next: NoteLeadsTo };

type Evaluate = (ctx: CompletionGateContext) => CompletionGateOutput | Promise<CompletionGateOutput>;
const MINT = Symbol("completion-gate");

/** A named completion gate. `evaluate` runs only while terminalReason is still
 *  "done" — the runner short-circuits the chain on the first reopen. */
export class CompletionGate {
  declare readonly name: string;
  declare readonly evidence: GateEvidence;
  /** What the harness read (observed), or whose reading it carries (inferred). */
  declare readonly rests: Observed | Reader;
  declare readonly evaluate: Evaluate;
  readonly #evaluate: Evaluate;

  private constructor(mint: symbol, name: string, evidence: GateEvidence, rests: Observed | Reader, evaluate: Evaluate) {
    if (mint !== MINT) throw new TypeError("a completion gate is made by observedGate or inferredGate");
    // Checked when the gate is made, so a name the lists do not hold stops the
    // table loading instead of failing a turn.
    if (!Object.hasOwn(evidence === "observed" ? OBSERVED : READERS, rests)) {
      throw new TypeError(`completion gate "${name}": "${String(rests)}" is not ${evidence === "observed" ? "in OBSERVED" : "one of READERS"}`);
    }
    this.#evaluate = evaluate;
    // Not writable, so assigning over a gate or Object.assign onto one throws.
    // Configurable only so a test can stand a double in (vi.spyOn); `intact`
    // tells a redefined gate from a made one.
    for (const [key, value] of Object.entries({ name, evidence, rests, evaluate })) {
      Object.defineProperty(this, key, { value, enumerable: true, writable: false, configurable: true });
    }
    Object.preventExtensions(this);
  }

  /** Made by one of the two constructors below, and still running what it was made with. */
  static intact(gate: unknown): gate is CompletionGate {
    return typeof gate === "object" && gate !== null && #evaluate in gate && gate.evaluate === gate.#evaluate;
  }

  static observed(
    name: string,
    observes: Observed,
    body: (ctx: CompletionGateContext) => GateBodyOutput | Promise<GateBodyOutput>,
  ): CompletionGate {
    return new CompletionGate(MINT, name, "observed", observes, (ctx) => {
      const watched = watchModelAsks(gateBodyScope(ctx.op.id), () => body(ctx));
      const settle = (out: GateBodyOutput): CompletionGateOutput => {
        if (watched.asks() > 0) {
          logger.error(`op=${ctx.op.id} gate "${name}" is declared observed, but a model was asked while it ran: nothing it found is used`);
          return CONTINUE;
        }
        return "note" in out ? deliver(name, ctx, out.note, out.next) : out;
      };
      return watched.result instanceof Promise ? watched.result.then(settle) : settle(watched.result);
    });
  }

  static inferred(
    name: string,
    reader: Reader,
    read: (ctx: CompletionGateContext) => Promise<Raised | null>,
  ): CompletionGate {
    return new CompletionGate(MINT, name, "inferred", reader, async (ctx) => {
      const raised = await watchModelAsks(gateBodyScope(ctx.op.id), () => read(ctx)).result;
      const fresh = raised && notYetRaised(ctx.op.id, name, raised);
      if (raised && !fresh) logger.info(`op=${ctx.op.id} gate "${name}" raised only what it raised before in this request: not raised again`);
      const note = fresh && readingNote(reader, fresh);
      if (!note) return CONTINUE;
      const out = deliver(name, ctx, note, "either");
      if (out.reopen) markRaised(ctx.op.id, name, fresh);
      return out;
    });
  }
}

/** A gate whose finding the harness observed. `body` does the gate's work and
 *  hands back its verdict, or `{ note }` to send the work back with. */
export const observedGate = CompletionGate.observed;

/** A gate whose finding is a model's reading. `read` does the gate's work and
 *  hands back what the reader raised, or null when there is nothing. */
export const inferredGate = CompletionGate.inferred;

/** The turn re-opens for the model to answer the note. A note the nudge budget
 *  refuses is not written, so it re-opens nothing. */
function deliver(name: string, ctx: CompletionGateContext, note: string, next: NoteLeadsTo): CompletionGateOutput {
  return appendNudgeAsUserMessage(ctx.op.id, ctx.turnIdx + 1, note, { ...gateSource(name, "nudge"), next }) ? { reopen: true } : CONTINUE;
}

/** The gate table: every row a made gate, the list fixed. */
export function gateTable(gates: readonly CompletionGate[]): readonly CompletionGate[] {
  for (const gate of gates) {
    if (!CompletionGate.intact(gate)) {
      throw new Error(`completion gate "${String((gate as { name?: unknown } | null)?.name)}" was not made by observedGate or inferredGate, or its evaluate was replaced`);
    }
  }
  return Object.freeze([...gates]);
}
