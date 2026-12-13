/**
 * What each model-written check has already raised in a request, so a reading
 * the agent has answered is not raised again (decide-outcome-gate-evidence.ts).
 *
 * Every reading's note says that showing why a point is wrong "is a complete
 * answer" (readingNote, decide-outcome-gate-contract.ts). The spec probe then
 * ran the same cached probe on the next done, failed the same way, and sent
 * the same output back: on column-shift (qwen4, 2026-12-12) the agent ran the
 * probe's case, showed the probe contradicted the task, kept its correct code,
 * and was sent back again until the run timed out. The gate knew one fact the
 * second time, that it was raising what the agent had already answered, and
 * the note's own promise says that answer stands.
 *
 * So a point or an output already delivered in this request is dropped, and a
 * reading with nothing new is not delivered. A new point, or a check that now
 * fails differently, is new and still goes out. Two raisings count as the same
 * after the parts that change between runs of one check are blanked (a probe's
 * random file name, durations, clock times): that only ever errs toward
 * silence.
 *
 * A leaf module, no imports: state-machine.ts clears it on op terminal.
 */

export interface RaisedParts {
  points?: readonly string[];
  output?: string;
}

const DELIVERED = new Map<string, Set<string>>();
const MAX_OPS = 500;

function sameRun(text: string): string {
  return text
    .replace(/\.lax-probe-[0-9a-f]+/gi, ".lax-probe")
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, "<duration>")
    .replace(/\s+/g, " ")
    .trim();
}

const pointKey = (gate: string, point: string) => `${gate}\0p\0${sameRun(point).toLowerCase()}`;
const outputKey = (gate: string, output: string) => `${gate}\0o\0${sameRun(output)}`;

/** What of `raised` this gate has not delivered in this op yet, or null when nothing is new. */
export function notYetRaised(opId: string, gate: string, raised: RaisedParts): RaisedParts | null {
  const seen = DELIVERED.get(opId);
  const points = Array.isArray(raised.points) ? raised.points.filter((p) => !seen?.has(pointKey(gate, String(p)))) : [];
  const output = typeof raised.output === "string" && raised.output.trim() && !seen?.has(outputKey(gate, raised.output)) ? raised.output : undefined;
  if (points.length === 0 && output === undefined) return null;
  return { ...(points.length ? { points } : {}), ...(output !== undefined ? { output } : {}) };
}

/** Record a reading as delivered: the agent has it to answer. */
export function markRaised(opId: string, gate: string, raised: RaisedParts): void {
  let seen = DELIVERED.get(opId);
  if (!seen) {
    seen = new Set();
    DELIVERED.set(opId, seen);
    if (DELIVERED.size > MAX_OPS) DELIVERED.delete(DELIVERED.keys().next().value!);
  }
  for (const p of raised.points ?? []) seen.add(pointKey(gate, String(p)));
  if (typeof raised.output === "string" && raised.output.trim()) seen.add(outputKey(gate, raised.output));
}

export function clearRaisedForOp(opId: string): void {
  DELIVERED.delete(opId);
}
