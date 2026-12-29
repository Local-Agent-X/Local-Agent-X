/**
 * A cut through a conversation never falls between a tool call and its results.
 *
 * What is kept of a cut chat starts at the cut. A result kept without its call
 * is one no provider takes, so the turn loop leaves it out (turn-loop/
 * orphan-tool-results.ts): with its call in the summary's part, it is then in
 * neither, and the model never learns of it. Every cut goes through here: the
 * compact by hand, the automatic one, one stored before this rule, the callers'
 * message caps, and the turn's own.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

/** How a kind of row names its tool calls, and the call it answers. */
export interface ToolPairing<Row> {
  calls(row: Row): readonly string[];
  answers(row: Row): string | undefined;
}

export const CHAT_ROW_PAIRING: ToolPairing<ChatCompletionMessageParam> = {
  calls: (row) => row.role === "assistant" ? (row.tool_calls ?? []).map((call) => call.id) : [],
  answers: (row) => row.role === "tool" ? row.tool_call_id : undefined,
};

/** Each result's place and its call's: the nearest one before it under that id,
 *  as ids can come again. */
function answeredCalls<Row>(rows: readonly Row[], pairing: ToolPairing<Row>): Array<{ call: number; result: number }> {
  const calledAt = new Map<string, number>();
  const pairs: Array<{ call: number; result: number }> = [];
  rows.forEach((row, at) => {
    for (const id of pairing.calls(row)) calledAt.set(id, at);
    const id = pairing.answers(row);
    const call = id === undefined ? undefined : calledAt.get(id);
    if (call !== undefined) pairs.push({ call, result: at });
  });
  return pairs;
}

/**
 * The cut at `at` moved off a call and its results: back `"to-call"`, which is
 * kept whole, or on `"past-results"`, so all of it is on the older side. The
 * same `at` when it splits none. Other rows may stand between a call's results,
 * and calls may overlap, so it moves until it splits nothing.
 */
export function wholeCallCut<Row>(rows: readonly Row[], at: number, pairing: ToolPairing<Row>, move: "to-call" | "past-results"): number {
  const pairs = answeredCalls(rows, pairing);
  let cut = at;
  for (;;) {
    const split = pairs.filter(({ call, result }) => call < cut && cut <= result);
    if (split.length === 0) return cut;
    cut = move === "to-call" ? Math.min(...split.map((p) => p.call)) : Math.max(...split.map((p) => p.result)) + 1;
  }
}

/** The last `max` chat rows, and those before them that their results need. */
export function lastWholeRows(rows: ChatCompletionMessageParam[], max: number): ChatCompletionMessageParam[] {
  return rows.slice(wholeCallCut(rows, Math.max(0, rows.length - max), CHAT_ROW_PAIRING, "to-call"));
}
