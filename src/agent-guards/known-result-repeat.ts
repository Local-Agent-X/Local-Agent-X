// Known-result repeat: a read-only call (same tool, same arguments) made again
// later in the op that returns exactly what it returned before. Exact-repeat
// (loop-detection.ts) only compares a call to the turn right before it, so a
// call repeated with other work in between reset its counter every time and
// was never named: qwen4 called browser read_console at steps 7, 11 and 29 of
// ice-spill, and Claude, Codex and Grok repeated navigate, tsc and read the
// same way (scoreboard 2026-12-11). Committing calls are out of scope here;
// stale-repeat.ts covers them.
//
// The answer is a message, never a block: the call already ran, and telling
// the model its result was the same as before is information it can act on.

import { noveltySignature } from "./loop-progress.js";

/** Remembered call keys; the oldest is forgotten first. */
const KEY_MEMORY = 256;

export interface KnownResultState {
  /** call key -> result signature, the turn it was first seen, whether it was named */
  byKey: Map<string, { sig: string; turn: number; warned: boolean }>;
}

export function createKnownResultState(): KnownResultState {
  return { byKey: new Map() };
}

/**
 * Record this turn's results and return what to tell the model, or null.
 * A key whose result changed is re-stamped (a poll that moves is not a
 * repeat). Each key is named once; after that the other guards own it.
 */
export function noteKnownResultRepeats(
  state: KnownResultState,
  calls: ReadonlyArray<{ name: string; arguments: string }>,
  results: ReadonlyArray<{ content: string; status?: string }>,
  turn: number,
  skip: (call: { name: string; arguments: string }) => boolean,
): string | null {
  const hits: Array<{ name: string; args: string; turn: number }> = [];
  calls.forEach((call, i) => {
    const result = results[i];
    if (!result || skip(call)) return;
    const key = `${call.name}:${call.arguments}`;
    const sig = noveltySignature(`${result.status ?? "ok"}\u0000${result.content}`);
    const prev = state.byKey.get(key);
    if (prev && prev.sig === sig && prev.turn !== turn) {
      if (!prev.warned) hits.push({ name: call.name, args: call.arguments, turn: prev.turn });
      prev.warned = true;
      return;
    }
    state.byKey.delete(key);
    state.byKey.set(key, { sig, turn, warned: false });
  });
  while (state.byKey.size > KEY_MEMORY) state.byKey.delete(state.byKey.keys().next().value!);
  if (hits.length === 0) return null;
  const lines = hits.map((h) => `- ${h.name} ${h.args.length > 120 ? `${h.args.slice(0, 117)}...` : h.args} (same result as step ${h.turn + 1})`);
  return "REPEATED CALL: these calls returned exactly the result they returned before:\n"
    + lines.join("\n")
    + "\nSending them again with the same arguments will return it again. If that result is a refusal or an error, "
    + "the call cannot work here: use another tool or approach. If you changed something since and expected a "
    + "different result, either the change did not take effect or this call cannot see it (a canvas drawing does "
    + "not show in a page snapshot): check it another way. Otherwise use the result you already have.";
}
