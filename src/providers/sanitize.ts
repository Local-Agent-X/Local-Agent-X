import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isAppWritten, isHarnessRow, markAppWritten } from "../harness-rows.js";
import { joinSentBy } from "../sent-by.js";
import { addSearches, searchesOn } from "./provider-search-history.js";
import { MODEL_REFUSAL_CODE } from "../canonical-loop/public/model-stop.js";
import {
  INTERRUPTED_TURN_BOUNDARY,
  TURN_ERROR_BOUNDARY_HEAD,
  TURN_ERROR_BOUNDARY_TAIL,
  TURN_ERROR_BODY_BOUND,
  TURN_ERROR_ECHO,
} from "../harness-text.js";

// ── Control-marker invariant ────────────────────────────────────────────────
//
// INVARIANT: message `content` holds only what a speaker actually said.
// Control-plane facts ABOUT a message (it was interrupted, it made tool
// calls, it failed) travel as structured fields (`_interrupted`, `_error`,
// like `_ephemeral`), never as inline text — a text marker in history is
// language the model reads and will eventually imitate. This has now bitten
// twice: the "[Tool calls this turn: …]" marker (removed from voice-ws) and
// the " [interrupted by user]" marker, which Grok echoed into a single
// assistant message containing 763 copies.
//
// This seam is the single enforcement point (every provider-bound history
// passes through buildCleanHistory → sanitizeHistory):
//  1. `_interrupted: true` / `_error: { code, message }` on a stored
//     assistant message render here — once each, canonically, as
//     INTERRUPTED_TURN_BOUNDARY / the turn-error boundary appended to that
//     message's provider-bound copy. Stored content and the UI transcript
//     stay clean.
//  2. Known marker text found INSIDE assistant content (legacy sessions
//     written before the flag, or model echoes of the markers) is scrubbed,
//     so polluted sessions self-heal instead of re-seeding the loop each turn.
//  3. A message whose content IS exactly a boundary sentence is the chat
//     path's deliberate standalone boundary row — kept verbatim.

/**
 * The two turn boundaries. Both are "this turn was cut short" facts rendered
 * for the model: INTERRUPTED_TURN_BOUNDARY for a user stop, the HEAD/TAIL
 * frame for a turn that died on a provider or loop error the UI already
 * showed (a 400, an exhausted retry streak, a deadline). Without the latter
 * the next turn's model sees a clean history plus "you errored out" and
 * re-does the work instead of explaining it.
 *
 * The literals live in harness-text.ts — the registry has to strip a model's
 * echo of them, and one definition is the only way that stays true. This
 * module owns the RENDERING and re-exports them, so canonical-run.ts and the
 * seam below keep importing them from here.
 */
export { INTERRUPTED_TURN_BOUNDARY, TURN_ERROR_BOUNDARY_HEAD, TURN_ERROR_BOUNDARY_TAIL };
export interface TurnError { code: string; message: string }

export function renderTurnErrorBoundary(err: TurnError): string {
  const code = err.code.replace(/\s+/g, " ").trim() || "error";
  const message = err.message.replace(/\s+/g, " ").trim();
  return `${TURN_ERROR_BOUNDARY_HEAD}${code}: ${message}${TURN_ERROR_BOUNDARY_TAIL}`;
}

function asTurnError(v: unknown): TurnError | null {
  if (!v || typeof v !== "object") return null;
  const { code, message } = v as Record<string, unknown>;
  return typeof code === "string" && typeof message === "string" ? { code, message } : null;
}

// Model echoes of an error boundary embedded in speech are scrubbed by
// TURN_ERROR_ECHO from the registry — the same pattern that guards the
// delivered reply, so history and delivery cannot disagree about what counts
// as an echo.
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A standalone `_error` boundary row is ALSO recognized by content — the
// structural flag can be dropped by copy paths — but recognition is
// deliberately STRICT, because a kept row is permanent while a scrubbed one
// merely degrades to the pre-recognition behavior (narration lost). So:
//  - the body must have renderTurnErrorBoundary's template shape — a bare
//    `code: message` with code ≤64 chars of [A-Za-z0-9_.-] and a single-line,
//    bracket-free message — so prose or bracketed payloads smuggled into the
//    frame fail recognition and fall through to the echo scrub;
//  - the bracket-free body also makes a multi-copy concatenation structurally
//    unmatchable (HEAD contains `[`, TAIL contains `]`), and
//    isStandaloneTurnErrorBoundary rejects any second HEAD explicitly;
//  - sanitizeHistory adds the history-level rule: content recognition only
//    applies when NO control-flagged row exists in the pass (flags re-render
//    boundaries, so a flagless frame beside one is an echo), and only to the
//    LAST matching row. When in doubt, scrub.
const TURN_ERROR_STANDALONE = new RegExp(
  `^${escapeRe(TURN_ERROR_BOUNDARY_HEAD)}[A-Za-z0-9_.-]{1,64}: [^\\[\\]\\r\\n]{0,${TURN_ERROR_BODY_BOUND}}?${escapeRe(TURN_ERROR_BOUNDARY_TAIL)}$`,
);

/** True iff `trimmed` is EXACTLY one canonically-shaped `_error` boundary. */
function isStandaloneTurnErrorBoundary(trimmed: string): boolean {
  // A second HEAD anywhere = concatenated echo copies, never one canonical row.
  if (trimmed.indexOf(TURN_ERROR_BOUNDARY_HEAD, 1) !== -1) return false;
  return TURN_ERROR_STANDALONE.test(trimmed);
}

// Registry of retired inline markers to scrub from assistant content.
// Add new entries here if another marker is ever found in the wild — and
// then go delete its writer, because writing one is the actual bug.
// `meansInterrupted` markers re-render as the canonical boundary; others
// scrub silently. Patterns tolerate model-mangled unclosed copies.
const CONTROL_MARKERS: Array<{ pattern: RegExp; meansInterrupted: boolean }> = [
  // Voice barge-in marker (writer removed 2026-07; legacy sessions + echoes).
  { pattern: /\s*\[interrupted by user\]?/g, meansInterrupted: true },
  // Tool-trace marker (writer removed 2026-06; legacy sessions may carry it).
  { pattern: /\s*\[Tool calls this turn:[^\]\n]*\]?/g, meansInterrupted: false },
];

/**
 * Enforce the control-marker invariant on one provider-bound message.
 * Returns the message unchanged when nothing applies (common case).
 */
function enforceMarkerInvariant(
  m: ChatCompletionMessageParam,
  keepFlaglessErrorBoundary = false,
): ChatCompletionMessageParam {
  if (m.role !== "assistant" || typeof m.content !== "string") return m;
  const rec = m as unknown as Record<string, unknown>;
  const turnError = asTurnError(rec._error);
  const errorBoundary = turnError ? renderTurnErrorBoundary(turnError) : null;

  // The chat path's deliberate standalone boundary rows: keep as-is, minus
  // the structural flag (provider payloads carry only role/content shape).
  // A flagless `_error` frame is kept ONLY when sanitizeHistory nominated
  // this row (no control-flagged sibling anywhere in the history, and this
  // is the last matching row); every other flagless frame is an echo and
  // falls through to the scrub below.
  const trimmed = m.content.trim();
  if (
    trimmed === INTERRUPTED_TURN_BOUNDARY ||
    (errorBoundary !== null && trimmed === errorBoundary) ||
    (keepFlaglessErrorBoundary && isStandaloneTurnErrorBoundary(trimmed))
  ) {
    if (rec._interrupted === undefined && rec._error === undefined) return m;
    return withoutControlFlags(m);
  }

  let interrupted = rec._interrupted === true;
  let content = m.content;
  for (const { pattern, meansInterrupted } of CONTROL_MARKERS) {
    pattern.lastIndex = 0;
    if (!pattern.test(content)) continue;
    if (meansInterrupted) interrupted = true;
    pattern.lastIndex = 0;
    content = content.replace(pattern, "");
  }
  // Model echoes of the boundary sentences embedded inside speech.
  while (content.includes(INTERRUPTED_TURN_BOUNDARY)) {
    content = content.replace(INTERRUPTED_TURN_BOUNDARY, "");
  }
  content = content.replace(TURN_ERROR_ECHO, "");

  if (content === m.content && !interrupted && errorBoundary === null) return m;

  // Render each control fact once, canonically, on the provider copy.
  content = content.trim();
  if (interrupted) {
    content = content ? `${content}\n\n${INTERRUPTED_TURN_BOUNDARY}` : INTERRUPTED_TURN_BOUNDARY;
  }
  if (errorBoundary !== null) {
    content = content ? `${content}\n\n${errorBoundary}` : errorBoundary;
  }
  return withoutControlFlags({ ...m, content } as ChatCompletionMessageParam);
}

/** Provider copy without the structural control flags (shallow copy). */
function withoutControlFlags(m: ChatCompletionMessageParam): ChatCompletionMessageParam {
  const copy = { ...m } as ChatCompletionMessageParam;
  const rec = copy as unknown as Record<string, unknown>;
  delete rec._interrupted;
  delete rec._error;
  delete rec._stopNote; // the limit's notice beside `_interrupted`: the reader's, not the model's
  return copy;
}

/**
 * Strip ephemeral self-check / quality-gate / middleware-nudge user messages
 * before persisting a session.
 *
 * Two filter mechanisms (defense-in-depth):
 *  1. Structural — the `_ephemeral: true` flag. NOTHING IN THE LIVE TREE
 *     SETS IT: its only writer was `src/agent-loop/run.ts`, deleted in the
 *     canonical-loop consolidation, so the check now catches nothing but
 *     sessions persisted before that. Today's nudges are emitted by
 *     canonical-loop/turn-loop/nudges.ts:appendNudgeAsUserMessage as
 *     op_messages stamped `content.kind === "nudge"`, and are dropped on
 *     the way into session.messages by canonical-loop/chat-runner/
 *     message-convert.ts:opMessageRowToChatParam — so a live nudge never
 *     reaches this function at all.
 *  2. Legacy strings — covers nudges that were saved before the flag existed,
 *     plus self-check / quality-gate messages that aren't routed through the
 *     middleware nudge path.
 *
 * The model still sees the nudge during the turn (it's in the in-memory
 * messages array). This filter runs only at persist + replay boundaries so
 * the chat transcript on reload doesn't show purple "You claimed..." bubbles
 * where tool calls used to render live.
 */
export function stripEphemeralMessages(messages: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  return messages.filter((m) => {
    // A tagged harness row is kept ON PURPOSE (harness-rows.ts): the model must
    // see the correction it was given last message. The prefix list below is
    // the old, drift-prone way of recognising these rows and stays only for
    // sessions written before the tag existed.
    if (isHarnessRow(m)) return true;
    // Structural marker — no live writer left (see the note above). Kept for
    // sessions persisted before the canonical-loop consolidation, whose rows
    // still carry the flag written by the since-deleted agent-loop/run.ts.
    if ((m as unknown as { _ephemeral?: boolean })._ephemeral === true) return false;

    if (m.role === "user" && typeof m.content === "string") {
      if (m.content.startsWith("[Self-check]")) return false;
      if (m.content.startsWith("Your previous response was empty.")) return false;
      if (m.content.startsWith("Tool errors occurred but you did not address them.")) return false;
      if (m.content.startsWith("You do NOT need approval.")) return false;
      // Action-claim / force-tool-use nudges. Listed by exact prefix because
      // older sessions on disk pre-date the _ephemeral flag — those messages
      // need to be filtered on load too.
      if (m.content.startsWith("You claimed to have created or scheduled")) return false;
      if (m.content.startsWith("You claimed to have added/updated/created/scheduled")) return false;
      if (m.content.startsWith("You claimed an action ")) return false;
      // NOTE: "SYSTEM: You have called ..." loop nudges are kept — the LLM must see them to stop looping
    }
    // Strip legacy empty-response placeholders so they don't pollute
    // future turns (breaks alternating-role expectation on Codex API).
    if (m.role === "assistant" && typeof m.content === "string") {
      if (m.content.includes("model returned an empty response") && m.content.length < 300) return false;
    }
    return true;
  });
}

/**
 * Sanitize a message history before sending it to a provider.
 * Strips orphaned tool_calls (assistant tool_calls without matching tool results)
 * and orphaned tool results (tool messages without matching assistant calls),
 * and enforces the control-marker invariant (see block comment above).
 *
 * The OpenAI Responses API in particular silently rejects requests with
 * malformed tool_call structure — the model returns zero output items, which
 * shows up as an empty response. This is the root cause of the bridge handler
 * returning empty placeholders even for benign messages like "hey".
 */
/** True when a row carries a non-empty attachments `images` prop (the
 *  nonstandard session.messages shape a caption-less photo row uses). */
function hasImagesProp(m: ChatCompletionMessageParam): boolean {
  const imgs = (m as unknown as Record<string, unknown>).images;
  return Array.isArray(imgs) && imgs.length > 0;
}

/**
 * The rows of every refused turn: from the request the provider declined
 * through its model_refusal boundary, tool rows between included. The
 * provider's classifier judges the whole conversation, so a refused request
 * left in history makes every later turn a refusal too (`echo hello` was
 * declined after a declined key read, 2026-09-28). The transcript keeps the
 * exchange for the user; the model is never shown it again.
 */
function refusedTurnRows(messages: ChatCompletionMessageParam[]): Set<number> {
  const drop = new Set<number>();
  const refusalHead = `${TURN_ERROR_BOUNDARY_HEAD}${MODEL_REFUSAL_CODE}: `;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const err = asTurnError((m as unknown as Record<string, unknown>)._error);
    const refused = err
      ? err.code === MODEL_REFUSAL_CODE
      : typeof m.content === "string" && m.content.trim().startsWith(refusalHead) && isStandaloneTurnErrorBoundary(m.content.trim());
    if (!refused) continue;
    let start = i - 1;
    while (start > 0 && messages[start].role !== "user") start--;
    // Every user row in the run before it went with the refused request: an
    // app row (a cut-off reasoning hand-back) ahead of a mid-turn message,
    // left in, kept every later message refused (2026-12-14).
    while (start > 0 && messages[start - 1].role === "user") start--;
    for (let k = Math.max(start, 0); k <= i; k++) drop.add(k);
  }
  return drop;
}

export function sanitizeHistory(history: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  type MsgRecord = Record<string, unknown>;
  const refused = refusedTurnRows(history);
  const messages = refused.size ? history.filter((_, i) => !refused.has(i)) : history;
  const callIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const m of messages) {
    const rec = m as unknown as MsgRecord;
    if (m.role === "assistant" && rec.tool_calls) {
      for (const tc of rec.tool_calls as Array<{ id: string }>) callIds.add(tc.id);
    }
    if (m.role === "tool" && rec.tool_call_id) {
      resultIds.add(rec.tool_call_id as string);
    }
  }
  const orphanedCallIds = new Set([...callIds].filter((id) => !resultIds.has(id)));

  // Nominate at most ONE flagless standalone `_error` boundary row for
  // content recognition (the genuine flag-dropped copy). When ANY control-
  // flagged row is present, the seam re-renders boundaries from flags, so a
  // flagless frame beside one is a model echo — none is nominated and the
  // echo scrub applies (sessions self-heal). With no flagged sibling, only
  // the LAST matching row can be the genuine copy; earlier ones are echoes.
  const anyControlFlagged = messages.some((m) => {
    const rec = m as unknown as MsgRecord;
    return rec._interrupted === true || asTurnError(rec._error) !== null;
  });
  let keepFlaglessBoundaryIdx = -1;
  if (!anyControlFlagged) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "assistant" || typeof m.content !== "string") continue;
      if (isStandaloneTurnErrorBoundary(m.content.trim())) {
        keepFlaglessBoundaryIdx = i;
        break;
      }
    }
  }

  const out: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    const m = enforceMarkerInvariant(raw, i === keepFlaglessBoundaryIdx);
    const rec = m as unknown as MsgRecord;
    if (m.role === "assistant" && rec.tool_calls) {
      if (orphanedCallIds.size > 0) {
        const cleaned = (rec.tool_calls as Array<{ id: string }>).filter((tc) => !orphanedCallIds.has(tc.id));
        if (cleaned.length === 0) {
          if (m.content) out.push(addSearches({ role: m.role, content: m.content } as ChatCompletionMessageParam, searchesOn(m)));
        } else {
          out.push({ ...m, tool_calls: cleaned } as typeof m);
        }
      } else {
        out.push(m);
      }
    } else if (m.role === "tool") {
      const tid = rec.tool_call_id as string | undefined;
      if (tid && callIds.has(tid) && !orphanedCallIds.has(tid)) {
        out.push(m);
      }
    } else {
      out.push(m);
    }
  }

  // Coalesce consecutive same-role text messages. Multiple bridge messages
  // arriving back-to-back with no agent reply (3x "hey") create runs of
  // user-only messages that violate the alternating-role expectation Codex
  // enforces and cause empty responses. Image-bearing rows are exempt —
  // mirror of build-input.ts collapseAdjacentUserMessages' hasImages guard:
  // the merge keeps only `last`'s props, so folding a caption-less photo row
  // (content is the string "") into a neighbor silently dropped its `images`
  // array, which seed-messages now revives into later-turn history.
  const coalesced: ChatCompletionMessageParam[] = [];
  for (const m of out) {
    const last = coalesced[coalesced.length - 1];
    if (
      last &&
      last.role === m.role &&
      (m.role === "user" || m.role === "assistant") &&
      typeof last.content === "string" &&
      typeof m.content === "string" &&
      !(last as unknown as MsgRecord).tool_calls &&
      !(m as unknown as MsgRecord).tool_calls &&
      !hasImagesProp(last) &&
      !hasImagesProp(m) &&
      // Never fuse a harness row into the user's own sentence: the merged row
      // would read as something the person said, and would lose the tag every
      // downstream consumer keys on.
      !isHarnessRow(last) &&
      !isHarnessRow(m)
    ) {
      // Merge into the previous message — on a COPY. `last` is often the live
      // session.messages row (callers pass stored history uncopied and
      // enforceMarkerInvariant returns the original when nothing applies);
      // mutating it would persist the merged text into stored history and the
      // reloaded transcript would show the boundary sentence twice.
      const joined = addSearches({ ...last, content: `${last.content}\n${m.content}` } as ChatCompletionMessageParam, searchesOn(m));
      // Part of the joined text is the app's, whichever row brought it.
      if (m.role === "user") joinSentBy(joined, last, m);
      coalesced[coalesced.length - 1] = isAppWritten(m) ? markAppWritten(joined) : joined;
      continue;
    }
    coalesced.push(m);
  }
  return coalesced;
}

