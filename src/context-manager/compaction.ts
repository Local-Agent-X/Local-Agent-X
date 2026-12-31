import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";

import { createLogger } from "../logger.js";
import { factNotesIn, stripHarnessMarkers, TOOL_RESULT_ROW_PREFIX } from "../harness-text.js";
import { searchesOn, searchRecord } from "../providers/provider-search-history.js";
import { guardedRewrite } from "./llm-rewrite-guard.js";
import { harnessRowKind, type HarnessRowKind } from "../harness-rows.js";
import { runForSession } from "../session/private-session.js";
import { markedMessage, senderOf } from "../memory/message-sender.js";
import { currentSummaryBudget, LOCAL_SUMMARY_BUDGET, type SummaryBudget } from "./summary-budget.js";
import { cutOpeningRow, DEFAULT_CARRY_CHARS, earlierSummaryText, isNothingNotable, leadingSystemRows, splitOpeningBriefs } from "./opening-rows.js";

const logger = createLogger("context-manager");

export const COMPACTION_SYSTEM_PROMPT = `You compact long conversation segments into a structured summary that the agent will use to continue working.

Output a tight summary covering exactly these sections (skip a section if empty):

DECISIONS: bullet list of choices the user explicitly made or approved (technologies, file locations, model choices, etc).
CONSTRAINTS: bullet list of "must do" / "must not do" rules the user stated. Preserve every "do NOT use X", "always Y", "must support Z". A standing wish about how you act counts ("show me before you post", "read me drafts before you send"): it still holds, for everything that follows, whatever single item the user has since said yes to. This is the highest-priority section — never drop a constraint.
FACTS_ABOUT_USER: bullet list of durable user facts mentioned (preferences, projects they own, tools they use). Skip transient mood.
OUTSTANDING_ASKS: bullet list of work the user requested that wasn't yet completed. An ask marked "[assistant's reply omitted — it was given at the time]" was answered; list it only if a later message shows it still open. A draft shown to the user and still waiting for their yes belongs here: what it is, who or where it goes to, that it is not sent, and that its text must be shown again before it goes.
FINDINGS: bullet list of what is established about the work, one line each, the ones the current task depends on first: the fact, then its evidence (the command, file, test or result that showed it). What the user saw or reported themselves belongs here in their own words, marked "the user reported". Say how far the evidence reaches: a check of one case shows that case. A guess nobody checked is not a finding. Keep what an earlier summary lists here; when a later result or report contradicts one, list only the newer and say what it replaced.
WORK_DONE: bullet list of what the agent's tool calls changed or established — files created or edited (by path), commands, builds and tests run and whether they passed, errors still unresolved. Paths, names and pass/fail results exactly as they appear. Mark each change VERIFIED when a test, build or run after it passed, otherwise NOT VERIFIED.
RULED_OUT: bullet list of what was tried and failed, or was checked and is not the cause, each with the evidence: the command, file or result that ruled it out. List only what the segment shows being tested; an idea nobody tested is not ruled out. Keep what an earlier summary lists here unless a later result overturned it.
CURRENT_TASK_STATE: one paragraph — what is the agent in the middle of doing right now, and which hypothesis or next step was it on, if any?

Rules:
- Quote user constraints near-verbatim — phrasing matters ("don't use X" vs "avoid X" can differ).
- Skip filler like "you said hi, agent said hi back".
- Skip tool call mechanics — only what they accomplished or ruled out. Name a command in plain words, never as the transcript's [called ...] markup.
- No preamble, no closing remarks. Start with the first section header.
- If the segment is genuinely empty of decisions/constraints/asks, reply with the single line: NOTHING_NOTABLE.`;

/**
 * Summarize a segment of older messages into a structured digest via the user's
 * configured provider (no new API key — routes through classifyWithLLM). Returns
 * null when the call is disabled (LAX_LLM_COMPACTION), times out, or fails, so
 * callers can fall back without ever blocking the loop. This is THE compaction
 * primitive — consumed by the canonical loop's history compaction
 * (turn-loop/compact-history.ts), a chat's checkpoint, cut by the harness or by
 * the user's Compact (checkpoint-history.ts), and a chat continued in a new one.
 *
 * A handoff brief the chat opened on comes back in front of the summary, whole
 * or cut to `carryChars` (opening-rows.ts).
 */
export function summarizeOldMessages(
  oldMessages: ChatCompletionMessageParam[],
  opts: {
    /** Whose conversation this is, so a private chat's is summarized on this
     *  machine or not at all (session/private-session.ts). null: no chat's, or
     *  the caller already runs as the chat's work. */
    sessionId: string | null;
    /** The chat model's context window, when the caller knows it: it bounds how
     *  long the summary may be. How much the summarizer reads follows its own
     *  model (summary-budget.ts). */
    windowTokens?: number;
    /** How long a carried brief may be, from a caller that knows the room the
     *  chat has. Absent → DEFAULT_CARRY_CHARS. */
    carryChars?: number;
    /** Gives the call up: a summary written ahead makes way for a turn
     *  (prepared-summary.ts). The answer is then null. */
    signal?: AbortSignal;
  },
): Promise<string | null> {
  return runForSession(opts.sessionId ?? undefined, () => writeSummary(oldMessages, opts.windowTokens, opts.carryChars, opts.signal));
}

async function writeSummary(oldMessages: ChatCompletionMessageParam[], windowTokens: number | undefined, carryChars = DEFAULT_CARRY_CHARS, signal?: AbortSignal): Promise<string | null> {
  const budget = await currentSummaryBudget(windowTokens);
  const { briefs, rest } = splitOpeningBriefs(oldMessages);
  const each = Math.floor(carryChars / Math.max(1, briefs.length));
  // A cut shorter than a summary says less than one: the summarizer reads the
  // brief then, and only the note naming its file is carried. With no window
  // the carry is the default length, set against the shortest summary bound.
  const leastCarry = windowTokens ? budget.replyChars : LOCAL_SUMMARY_BUDGET.replyChars;
  const carries = each >= leastCarry || briefs.every((m) => messageText(m).length <= each);
  const carried = briefs.map((m) => cutOpeningRow(messageText(m), carries ? each : 0));
  const segment = carries ? rest : oldMessages;
  if (segment.length === 0) return carried.join("\n\n") || null;
  let summary = await summarizeSegment(segment, budget, signal);
  // Nothing to add to what the segment opened on: that still stands.
  if (summary && isNothingNotable(summary)) summary = earlierWords(segment, budget.replyChars) || summary;
  return summary && [...carried, summary].join("\n\n");
}

/** What the rows a segment opens on say, in at most `maxChars`. */
function earlierWords(segment: ChatCompletionMessageParam[], maxChars: number): string {
  const said = segment.slice(0, leadingSystemRows(segment)).map((m) => earlierSummaryText(messageText(m)));
  return cutOpeningRow(said.filter((text) => !isNothingNotable(text)).join("\n\n"), maxChars);
}

async function summarizeSegment(segment: ChatCompletionMessageParam[], budget: SummaryBudget, signal?: AbortSignal): Promise<string | null> {
  const transcript = buildSummaryTranscript(segment, budget);

  const basePrompt = `Conversation segment to summarize (${segment.length} messages):\n\n${transcript}`;

  try {
    const { classifyWithLLM } = await import("../classifiers/classify-with-llm.js");
    // guardedRewrite screens each attempt for degenerate output (looping
    // text, runaway lines, emptiness) and for summaryRejection (a transcript
    // echo, or "nothing notable" over real work), and gives the model ONE
    // structured retry with the rejection reason before surfacing null —
    // which callers already treat as a summarize failure (compact-history
    // feeds it into the circuit breaker; the caller then keeps the longest
    // tail that fits rather than injecting a summary that says nothing).
    // Transport-level nulls (kill-switch, 30s timeout, provider error)
    // short-circuit inside guardedRewrite without a retry, so the existing
    // latency and kill-switch behavior is unchanged.
    //
    // Live guard branches AT THIS SEAM: only the loop detectors can fire.
    // classifyWithLLM's parse below already maps whitespace-only output to
    // null (→ the transport-null path, not the guard's empty branch), and
    // maxResponseChars 6000 makes a >10k-char line unreachable. Both branches
    // stay in the guard because it is a shared primitive — other seams have
    // different parse/limit envelopes.
    return await guardedRewrite(
      (_attempt, feedback) =>
        classifyWithLLM<string>({
          category: "compaction",
          role: "review",
          systemPrompt: COMPACTION_SYSTEM_PROMPT,
          userPrompt: feedback
            ? `${basePrompt}\n\nYour previous summary was rejected: ${feedback}. Produce a corrected summary following the same section rules.`
            : basePrompt,
          timeoutMs: budget.timeoutMs,
          maxResponseChars: budget.replyChars,
          envDisableVar: "LAX_LLM_COMPACTION",
          signal,
          parse: (raw) => {
            const trimmed = raw.trim();
            return trimmed.length > 0 ? trimmed : null;
          },
        }),
      { maxAttempts: 2, validate: (text) => summaryRejection(text, segment) },
    );
  } catch (e) {
    logger.warn(`[context] LLM compaction call failed: ${(e as Error).message}`);
    return null;
  }
}

// Transcript size bound: summary-budget.ts. A summarizer whose window
// is not known keeps the 30k characters that stay near 10k tokens even for
// dense snapshot text: Ollama truncates an over-long prompt from the FRONT,
// dropping the instructions, and the model then continues the conversation
// instead of summarizing (reproduced 2026-09-14: a ~42k-token head of browser snapshots came back as
// "Now I'll archive the selected items. [called browser(...)]"). Tool results
// only need "what they accomplished" (the prompt says so); user rows carry the
// constraints the summary must never drop, so they keep the most.

function messageText(m: ChatCompletionMessageParam): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .filter((p) => typeof p === "object" && "text" in p)
      .map((p) => String((p as { text: string }).text))
      .join(" ");
  }
  return "[non-text]";
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [${text.length - max} chars clipped]` : text;
}

/** The order rows are left out in when the transcript is over its budget. */
const DROP_ORDER = ["scaffolding", "work", "user"] as const;
type DropClass = (typeof DROP_ORDER)[number];

/**
 * When a row the harness wrote is left out, by what it was written for. It
 * wears the user's role, and counted as the user's words it outlasted every
 * assistant and tool row: a two-hour tool turn has a digest every few steps,
 * and its summary was written from those. What the harness repeats or can look
 * up again goes first; a row that carries work goes with the work, and what the
 * chat is about stays as long as the user's words do.
 */
const HARNESS_DROP_CLASS: Record<HarnessRowKind, DropClass> = {
  nudge: "scaffolding",
  recall: "scaffolding",
  digest: "scaffolding",
  completion: "work", // what background work ended with
  cutoff: "work", // the model's own reasoning
  search: "work", // what it searched for
  context: "user", // what the user's first message answers
};

/** The calls a stored assistant row made, which are beside its text: without
 *  them a summary can say what came back and not what was run. An op's rows
 *  have them in the text already (turn-loop/compact-history.ts). */
function callsOn(m: ChatCompletionMessageParam): string {
  if (m.role !== "assistant" || !m.tool_calls) return "";
  return m.tool_calls.map((call) => {
    if (call.type !== "function") return `[called ${call.type}()]`;
    const { name, arguments: args } = call.function;
    return `[called ${name}(${args.length > 200 ? `${args.slice(0, 200)}…` : args})]`;
  }).join("\n");
}

/** Bounded `[role]: text` transcript. Tool results (role "tool", or the
 *  canonical loop's "[tool result]"-prefixed user rows) are clipped hardest; if
 *  it still exceeds the budget, rows are dropped oldest first: the harness's
 *  own (HARNESS_DROP_CLASS), then the assistant's and the tools', and user rows
 *  only after those run out. The system rows it opens on share half the budget
 *  and are never dropped (opening-rows.ts).
 *
 *  A tool row's framing is dropped before the clip so the budget buys the
 *  tool's OUTPUT. memory_search wraps its hits in ~480 characters of harness
 *  instruction, which is longer than a tool row's whole allowance: the clip
 *  kept the envelope and cut every retrieved value, leaving a summary that
 *  read like the search had returned nothing (2026-09-23). Framing the
 *  harness wrote tells a summarizer nothing it needs.
 *
 *  A fact the harness stated about the call is different (a worker's run that
 *  changed nothing, a call that never got a result): it is the one part of
 *  the row a summary must not lose, so it follows the clipped output whole. */
export function buildSummaryTranscript(messages: ChatCompletionMessageParam[], budget: SummaryBudget = LOCAL_SUMMARY_BUDGET): string {
  const lead = leadingSystemRows(messages);
  const rows = messages.map((m, i) => {
    const text = messageText(m);
    if (i < lead) return { line: `[${m.role}]: ${cutOpeningRow(text, Math.floor(budget.transcriptChars / 2 / lead))}`, drops: "work" as DropClass, harness: false, opening: true, dropped: false };
    const kind = m.role === "tool" || text.startsWith(TOOL_RESULT_ROW_PREFIX) ? "tool" : m.role === "user" ? "user" : "assistant";
    const body = kind === "tool" ? stripHarnessMarkers(text).trim() : text;
    // What the harness stated about the call is kept whole, after the clip:
    // inside it, a long result would cut the note off its own end.
    // A search the provider ran is on the reply's row, not in its words.
    const facts = kind === "tool" ? factNotesIn(text) : [searchRecord(searchesOn(m)), clip(callsOn(m), budget.rowChars.assistant)];
    const sender = kind === "user" ? senderOf(m, text) : undefined;
    if (sender) return { line: markedMessage(text, sender, (words) => clip(words, budget.rowChars.user)), drops: "user" as DropClass, harness: false, opening: false, dropped: false };
    const line = [clip(body, budget.rowChars[kind]), ...facts].filter(Boolean).join(" ");
    const wroteFor = harnessRowKind(m);
    const drops: DropClass = wroteFor ? HARNESS_DROP_CLASS[wroteFor] : kind === "user" ? "user" : "work";
    return { line: `[${m.role}]: ${line}`, drops, harness: wroteFor !== undefined, opening: false, dropped: false };
  });
  let total = rows.reduce((sum, r) => sum + r.line.length + 2, 0);
  for (const going of DROP_ORDER) {
    for (const row of rows) {
      if (total <= budget.transcriptChars) break;
      if (row.opening || row.dropped || row.drops !== going) continue;
      row.dropped = true;
      total -= row.line.length + 2;
    }
  }
  // A kept user row whose reply was dropped reads as an unanswered ask, and the
  // summarizer listed such asks as OUTSTANDING (2026-09-27: a resume question
  // answered hours earlier came back as the current task). Say the reply
  // existed. A harness row between the two is no reply.
  const omitted = rows.filter((r) => r.dropped).length;
  const kept: string[] = [];
  rows.forEach((r, i) => {
    if (r.dropped) return;
    const next = rows.slice(i + 1).find((later) => !later.harness);
    kept.push(r.drops === "user" && next?.dropped && next.drops === "work" ? `${r.line}\n[assistant's reply omitted — it was given at the time]` : r.line);
  });
  if (omitted > 0) kept.unshift(`[${omitted} older messages omitted to fit the summarizer's context]`);
  return kept.join("\n\n");
}

// A summary never needs the transcript's own markup; seeing it means the model
// continued the conversation instead of summarizing it.
const TRANSCRIPT_MARKUP = /\[called [\w.-]+\(|\[tool result\]|^\[(user|assistant|tool|system)\]:/m;

/**
 * Substance: the segment holds work a summary must carry. muse answered
 * NOTHING_NOTABLE for 56 messages of file reads, test runs and its own
 * analysis of a failing suite (2026-09-17), and that one word replaced ~8,900
 * tokens of history — which is why the model then re-read the same files up to
 * 30 times in a run. The escape hatch is for a genuinely empty stretch.
 */
const SUBSTANCE_MIN_MESSAGES = 6;
const SUBSTANCE_MIN_WORK_ROWS = 3;
/** A row that carries work: a tool call, its result, or a substantial answer. */
const WORK_ROW = /\[called [\w.-]+\(|\[tool result\]/;

function hasSubstance(messages: ChatCompletionMessageParam[]): boolean {
  if (messages.length < SUBSTANCE_MIN_MESSAGES) return false;
  const work = messages.filter((m) => {
    const text = typeof m.content === "string" ? m.content : "";
    return WORK_ROW.test(text) || text.length > 200;
  });
  return work.length >= SUBSTANCE_MIN_WORK_ROWS;
}

/** Why this summary is unusable, or null when it stands. */
function summaryRejection(text: string, messages: ChatCompletionMessageParam[]): string | null {
  if (isNothingNotable(text) && hasSubstance(messages)) {
    return `the segment is ${messages.length} messages of real work (file reads, commands, results) — summarize what was decided, what is still outstanding, and what you were in the middle of`;
  }
  return transcriptEchoError(text);
}

function transcriptEchoError(text: string): string | null {
  return TRANSCRIPT_MARKUP.test(text)
    ? "it continued the conversation (tool-call or role markup) instead of summarizing it"
    : null;
}
