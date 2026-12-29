// How each of the agent's turns ended: did a question reach the user?
//
// A question reaches the user three ways: the `ask_user` tool, the `ask` of a
// `wrap_up`, and plain prose that ends the turn. The first two are read from
// the op store: the call's own row says whether it succeeded, and only a
// succeeded call was shown to the user. A tool_start proves nothing, because
// src/tools/ask-user-tool.ts refuses the first ask_user of a request that has
// built nothing (status "blocked", block layer "ask-user") and tells the agent
// to decide for itself.
//
// Prose is the one heuristic. It applies only to a turn no closing tool ended,
// and reads the final text for a sentence that ends in a question mark (code
// aside). Where it looks depends on a fact, whether the turn did any work:
//   - no work done: anywhere in the text. An agent that stopped to ask often
//     puts the question first and then says what it found and what it will do
//     with the answer.
//   - work done: the last paragraph only. A question earlier in a report of
//     finished work is usually one the agent went on to settle itself; such a
//     turn carries `questionMarkElsewhere`, which the summary counts, so the
//     miss is visible instead of guessed at.
//
// Which tools ask, which close a turn, and what counts as work done are the
// product's own answers (tool-registry, committing-tool-check), not a list here.
import { askedQuestionOf, closesTurn } from "../../src/tool-registry.ts";
import { opCommittedSubstantiveWork } from "../../src/committing-tool-check.ts";
import { chatOpSteps } from "./op-store.mjs";

/** The part of a final text that puts a question, or null: its last paragraph
 *  when a sentence there is a question, or with `anywhere` the whole text when
 *  any sentence is. */
export function closingQuestionOf(text, { anywhere = false } = {}) {
  const whole = String(text ?? "").trim();
  const part = anywhere ? whole : whole.split(/\r?\n[ \t]*\r?\n/).pop().trim();
  // Code is not a sentence: a ternary or a query string asks the user nothing.
  const said = part.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  // Closing emphasis, quotes and brackets are not part of the sentence.
  return /\?[*_~"'”’)\]]*(\s|$)/.test(said) ? part : null;
}

function classifyOp(op) {
  const end = {
    kind: "none", channel: null, question: null, refusedAsks: 0, failedAsks: 0,
    // Work the user would see, landed in this op, by the measure that also
    // decides whether ask_user is refused. Any shell command that ran counts.
    workDone: opCommittedSubstantiveWork(op.turns), questionMarkElsewhere: false,
  };
  let closed = false;
  const delivered = [];
  for (const step of op.steps) {
    for (const call of step.calls) {
      if (call.status === "ok" && closesTurn(call.name)) closed = true;
      const asked = askedQuestionOf(call.name, call.args);
      if (!asked) continue;
      if (call.status === "ok") delivered.push({ channel: call.name, question: asked.text });
      else if (call.status === "blocked" && call.blockedBy === "ask-user") end.refusedAsks++;
      else end.failedAsks++;
    }
  }
  if (delivered.length) {
    return { ...end, kind: "asked", channel: delivered.at(-1).channel, question: delivered.map((d) => d.question).join("\n\n") };
  }
  const finalText = op.steps.at(-1)?.text ?? "";
  const question = closed ? null : closingQuestionOf(finalText, { anywhere: !end.workDone });
  if (question) return { ...end, kind: "asked", channel: "prose", question: finalText.trim() };
  end.questionMarkElsewhere = finalText.includes("?");
  if (end.refusedAsks > 0) end.kind = "refused";
  return end;
}

/**
 * How one user message's turn ended, over the chat ops it ran (normally one):
 *   kind "asked"    a question reached the user, on `channel`
 *                   ("ask_user" | "wrap_up" | "prose"), reading `question`
 *   kind "refused"  the agent tried ask_user, was told to decide for itself,
 *                   and ended the turn without a question
 *   kind "none"     no question was delivered or refused
 * `refusedAsks` counts refusals whatever the kind: an agent refused once that
 * asks again and is heard is "asked" with refusedAsks 1.
 */
export function classifyTurnEnd(ops) {
  const ends = ops.map(classifyOp);
  const sum = (k) => ends.reduce((n, e) => n + e[k], 0);
  const end = ends.findLast((e) => e.kind === "asked") ?? ends.findLast((e) => e.kind === "refused") ?? ends.at(-1);
  return {
    ...(end ?? { kind: "none", channel: null, question: null, questionMarkElsewhere: false }),
    refusedAsks: sum("refusedAsks"), failedAsks: sum("failedAsks"), workDone: ends.some((e) => e.workDone), ops: ops.length,
  };
}

/** Classify the turn a user message just ran: the session's chat ops not in
 *  `seen`, once they have settled (the reply stream can close a moment before
 *  the op's last write). */
export async function readTurnEnd(dataDir, sessionId, seen, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ops = chatOpSteps(dataDir, { sessionId, seen });
    const settled = ops.length > 0 && ops.every((o) => o.status !== "running" && o.status !== "pending");
    if (settled || Date.now() >= deadline) return { ...classifyTurnEnd(ops), settled };
    await new Promise((r) => setTimeout(r, 250));
  }
}
