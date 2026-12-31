/**
 * A loop's copies leave the model's view.
 *
 * Telling a looping model to stop while its last requests still hold the same
 * reply several times over does not work: the copies are the strongest example
 * of what comes next. A chat was told so after its third copy and wrote the
 * same sentence again at once (qwen4, 2026-12-31); of 8 chats this guard spoke
 * up in, 5 went on to the hard stop, most of them on Grok.
 *
 * The repeat-output guard counts the copies and the count is kept on each
 * assistant row (`repeats`: 1 for the first copy of an earlier reply, 2 for the
 * next). Once a run reaches COLLAPSE_AT, its rows are shown without what they
 * repeat:
 *
 *  - a step whose every call was already made nearby and brought back the same
 *    result, or never ran, goes whole, its results with it;
 *  - any other step keeps its calls and results, and loses only its words.
 *
 * The reply the copies repeat stays. A picture is never the same result: two
 * screenshots carry the same text.
 *
 * Worked out from the rows alone, so a restart, and the chat's next message
 * (the count is saved with the session), send the same bytes. A row added
 * later never changes what an earlier collapse left, so the cached prefix
 * breaks once, at the tail. Per-turn view only: the stored rows and the chat
 * the user reads keep every copy.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { resultSignature } from "../../agent-guards/known-result-repeat.js";
import { MISSING_TOOL_OUTPUT } from "../../codex-message-convert.js";
import { withoutRepeatNote } from "../../tool-execution/repeated-call-note.js";
import { extractToolResultText, toolResultImages } from "./content-extract.js";

/** The copy at which a run is a loop: the guard speaks up and the view drops it. */
export const COLLAPSE_AT = 2;
/** How many steps before a run a call may have been made first: as far back as
 *  the guard looks for the reply a copy repeats (middlewares/repeat-output.ts). */
export const REPEAT_LOOKBACK = 4;

interface Call { id?: unknown; name?: unknown; arguments?: unknown }
interface Step { at: number; calls: Call[]; repeats: number; results: Map<unknown, CanonicalMessage> }

/** How many copies in a row this row is; 0 for a row that repeats nothing. */
export function repeatsOf(content: unknown): number {
  const n = (content as { repeats?: unknown } | null | undefined)?.repeats;
  return typeof n === "number" && n > 0 ? n : 0;
}

/** The turn's rows with the count on its reply. */
export function markRepeats<M extends { role: string; content: unknown }>(messages: M[], repeats: number): M[] {
  if (repeats === 0) return messages;
  return messages.map((m) => (m.role === "assistant" ? { ...m, content: { ...(m.content as object), repeats } } : m));
}

const callKey = (c: Call): string => `${String(c.name)}:${String(c.arguments)}`;

/** The steps of every run that became a loop, each run with the index of the
 *  first step its calls may repeat. */
function loopRuns(steps: Step[]): { from: number; members: number[] }[] {
  const runs: { from: number; members: number[] }[] = [];
  let members: number[] = [];
  let loop = false;
  const close = () => {
    if (loop) runs.push({ from: Math.max(0, members[0] - REPEAT_LOOKBACK), members });
    members = [];
    loop = false;
  };
  steps.forEach((step, i) => {
    if (step.repeats === 0) return;
    if (step.repeats === 1) close();
    members.push(i);
    if (step.repeats >= COLLAPSE_AT) loop = true;
  });
  close();
  return runs;
}

/** What a call brought back, to compare: null when it never ran. */
function outcomeOf(row: CanonicalMessage | undefined): string | null {
  if (!row) return null;
  const text = extractToolResultText(row.content);
  if (text.startsWith(MISSING_TOOL_OUTPUT)) return null;
  return resultSignature(withoutRepeatNote(text), "");
}

function withoutWords(m: CanonicalMessage): CanonicalMessage {
  const { textWithoutUpdates: _notes, ...rest } = m.content as Record<string, unknown>;
  return { ...m, content: { ...rest, text: "" } };
}

/** The view without what a loop repeated. The same array when nothing did. */
export function withoutRepeatedSteps(messages: CanonicalMessage[]): CanonicalMessage[] {
  const steps: Step[] = [];
  messages.forEach((m, at) => {
    const c = m.content as { toolCalls?: unknown; toolCallId?: unknown } | null | undefined;
    if (m.role === "assistant") steps.push({ at, calls: Array.isArray(c?.toolCalls) ? c.toolCalls as Call[] : [], repeats: repeatsOf(c), results: new Map() });
    if (m.role === "tool_result") steps.at(-1)?.results.set(c?.toolCallId, m);
  });
  const runs = loopRuns(steps);
  if (runs.length === 0) return messages;

  const gone = new Set<CanonicalMessage>();
  const wordless = new Set<CanonicalMessage>();
  for (const { from, members } of runs) {
    const copies = new Set(members);
    const seen = new Map<string, string | null>();
    for (let i = from; i <= members[members.length - 1]; i++) {
      const { at, calls, results } = steps[i];
      const rows = calls.map((c) => results.get(c.id));
      const nothingNew = calls.every((c, n) => {
        if (!seen.has(callKey(c)) || (rows[n] && toolResultImages(rows[n].content).length > 0)) return false;
        const outcome = outcomeOf(rows[n]);
        return outcome === null || outcome === seen.get(callKey(c));
      });
      if (copies.has(i) && nothingNew) {
        gone.add(messages[at]);
        for (const row of rows) if (row) gone.add(row);
        continue;
      }
      if (copies.has(i)) wordless.add(messages[at]);
      calls.forEach((c, n) => seen.set(callKey(c), outcomeOf(rows[n])));
    }
  }
  return messages.filter((m) => !gone.has(m)).map((m) => (wordless.has(m) ? withoutWords(m) : m));
}
