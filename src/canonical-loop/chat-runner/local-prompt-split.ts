/**
 * The prompt's stable prefix: which rendered system-prompt sections stay in
 * the system text and which ride a row of their own after the user's message
 * (recalledContextText below). On every provider.
 *
 * Every provider caches a prompt by PREFIX, whether it keys on the tokens of a
 * rendered chat template (a local runtime), on the request's leading bytes
 * (OpenAI, Codex, xAI, Gemini) or on breakpoints the request marks (Claude).
 * The system text comes before the conversation in all of them. So a section
 * that changes between two user messages — recalled memory, the clock, a
 * notification, a turn directive — does not cost its own size: everything
 * after it is read again, the whole conversation included. Measured on
 * qwen3.6:27b: 30-37k tokens at every user message, the whole prompt (EXP-12,
 * docs/harness/HARNESS_LOG.md). On Claude, where a re-read is a cache write:
 * a night's chat read ~24k tokens from cache at each new message and wrote the
 * other 98-266k, because the clock and the day's log sat 18k tokens into the
 * system text (2026-12-24).
 *
 * The rule is by VOLATILITY, not by the builder's static/dynamic type: the
 * riders, the file-access notice, the channel context and the canary block
 * are typed dynamic but are byte-stable for a session, so they stay in the
 * head. What moves is what is rebuilt per op from per-turn inputs.
 *
 * Every section id the builders emit is classified in exactly one of the two
 * sets below; local-prompt-split.test.ts scans the builders and fails on a
 * new id that is in neither, so a section added later cannot silently break
 * the prefix (tail) or silently change what the model reads as system (head).
 */
import type { RenderedPromptSection } from "../../context/system-prompt-builder.js";
import type { PreparedAgentRequest } from "../../agent-request/types.js";
import { modelStablePrefix } from "../../local-runtimes/model-profile.js";
import { RECALLED_CONTEXT_CLOSE, RECALLED_CONTEXT_OPEN } from "../../harness-text.js";
import { measurePromptSection, type PromptSectionTelemetry } from "../../prompt-telemetry.js";
import { pinMemoryContext } from "./local-memory-pin.js";

/** Rebuilt per op from per-turn inputs; each one changes across messages. */
export const TRAILING_SECTION_IDS: ReadonlySet<string> = new Set([
  "context-block-volatile",
  "relevant-memories",
  "smart-context",
  "memory-orchestrator",
  // A fact about this machine learned after the chat's head froze; it changes
  // only when a new one appears (context/system-prompt-builder.ts).
  "machine-facts-since",
  // What the frozen project catalog and connected-APIs sections no longer
  // match (context/catalog-sections.ts).
  "catalog-since",
  "notifications",
  "background-completions",
  // The notes left for a personal agent, shown in its chat on the turn they are read
  // (agents/agent-inbox.ts): other agents' words, so data, and gone the next turn.
  "agent-notes-left",
  "other-agents",
  "memory-curate",
  "turn-directive",
  "short-reply-context",
  // A drive turn's front window and selection, read when its message arrived
  // (drive-mode/screen-now.ts): other apps' words, so data.
  "screen-now",
]);

/**
 * Rebuilt per message like the trailing sections, but instructions, not
 * data: the learned-workflow nudge (a harnessNotice telling the model to load
 * a protocol) and the attachment note (the paths of this message's files).
 * The recalled-data frame says "never as instructions", so they ride the same
 * row AFTER its close marker, in their own framing. They sat in the head until
 * 2026-12-01 and, being appended at the system text's end, changed it at
 * every message that matched a different protocol or carried a file: three of
 * four Grok follow-ups re-read 50k+ tokens of tools and history for ~800
 * characters of note.
 */
export const NOTICE_SECTION_IDS: ReadonlySet<string> = new Set([
  "learned-protocol",
  "file-attachments",
]);

/** Byte-stable for a session (or for the process), whatever their type. */
export const HEAD_SECTION_IDS: ReadonlySet<string> = new Set([
  // The memory context's stable half: profile files, project brief and
  // core_memory (memory/context.ts buildContextBlockParts). It rode the tail
  // whole until 2026-11-02, so its ~4.5k tokens were re-read with every
  // message. Rebuilt per message it still changes whenever memory does, so
  // the head holds the chat's first one (local-memory-pin.ts).
  "context-block",
  "system-prompt-override",
  "core-identity",
  "runtime-context",
  "identity-names",
  // Who a personal agent is, in its standing chat: changes only when the user edits the agent.
  "personal-agent",
  // A room's brief for its lead (rooms/room-lead.ts): changes only when the room does.
  "room-lead",
  "app-manifest",
  // What this computer allows, in a code session (context/system-prompt-builder.ts): snapshotted per session.
  "machine-facts",
  "agent-rules",
  "provider-hint",
  "tool-guidance",
  "recall-reflex",
  // Frozen for the chat; what changed since rides `catalog-since` (context/catalog-sections.ts).
  "project-catalog",
  "integrations",
  "project-rules", // a code session's AGENTS.md (context/project-agents-md.ts): the file's bytes, unchanged turn to turn
  "project-instructions", // the owner's words for a chat project (context/project-instructions-section.ts): unchanged until they edit them
  "project-documents", // a chat project's documents in full (memory/project-docs/full-text.ts): unchanged until a document is
  "channel-context",
  "bridge-context",
  "canary",
  "file-access",
  "provider-rider",
  "model-family-rider",
  "voice-mode", // a spoken turn's instructions (server/voice-prompt-plan.ts): fixed for the call
  // The folded compaction summary. It changes only when a compaction lands,
  // and that is one miss per compaction — the ordinary price of compacting.
  "system-history",
]);

export interface SplitPrompt {
  /** The system message: every head section, in the builder's order. */
  head: string;
  /** The sections `head` is the text of, in order, for a provider that marks
   *  how much of it never changes (build-system-prompt.ts stableSystemPrefixLength). */
  headSections: RenderedPromptSection[];
  /** The trailing row's recalled data, or "" when no tail section rendered this op. */
  tail: string;
  tailIds: string[];
  /** The trailing row's instructions (NOTICE_SECTION_IDS), after the data. */
  notices: string;
  noticeIds: string[];
}

/** A base-prompt part id is `core-identity/<heading>`; the family is the head. */
function family(id: string): string {
  return id.includes("/") ? id.slice(0, id.indexOf("/")) : id;
}

/** Whether a section rides the cached head rather than the trailing row. */
export function isHeadSection(id: string): boolean {
  const f = family(id);
  return !TRAILING_SECTION_IDS.has(f) && !NOTICE_SECTION_IDS.has(f);
}

type SplitInput = Pick<PreparedAgentRequest, "provider" | "model" | "renderedPromptSections">;

/**
 * Every provider splits; a local model alone can opt out, in its profile
 * (local-runtimes/model-profile.ts stablePrefix), for a chat template that
 * cannot take the trailing row.
 *
 * It began with local runtimes, then xAI, whose cache keys on the prompt
 * prefix on the server the conversation header routes to
 * (providers/adapters/xai-cache-routing.ts): with the per-op sections in the
 * system message, a Grok voice call re-read 45k-50k of a 75k-token prompt at
 * every message (24-39% cached, 2026-11-16) while the steps inside one reply
 * read 79-99%. The others kept one system text for no reason of their own:
 * the same sections changed in it at every message, and the same history was
 * read again behind them.
 */
function splitsStablePrefix(p: SplitInput): boolean {
  return p.provider !== "local" || modelStablePrefix(p.model, { provider: p.provider });
}

/** One split per request: the memory pin below is told each line once, so the
 *  adapter and the op seed must read the same result, not compute two. */
const splits = new WeakMap<SplitInput, SplitPrompt | null>();

/** This request's split, or null when its model keeps one system message
 *  (a local model whose profile opts out). Both the adapter (the head) and the op seed (the
 *  tail's row) read it, from the same final sections. The memory context in
 *  the head is the one the chat (`sessionId`) started with
 *  (local-memory-pin.ts); what memory gained since leads the tail. */
export function localPromptSplit(prepared: SplitInput, sessionId: string): SplitPrompt | null {
  if (splits.has(prepared)) return splits.get(prepared) ?? null;
  let split: SplitPrompt | null = null;
  if (splitsStablePrefix(prepared)) {
    const sections = [...prepared.renderedPromptSections];
    const at = sections.findIndex((s) => s.id === "context-block");
    let changes = "";
    if (at >= 0) {
      const pinned = pinMemoryContext(sessionId, sections[at].text);
      const { id, type, measurement } = sections[at];
      if (pinned.head !== sections[at].text) sections[at] = { ...sections[at], text: pinned.head, measurement: measurePromptSection(id, type, pinned.head, measurement.spentOn) };
      changes = pinned.changes;
    }
    split = splitPromptForStablePrefix(sections);
    if (changes) split = { ...split, tail: `${changes}\n\n${split.tail}`, tailIds: ["memory-changes", ...split.tailIds] };
  }
  splits.set(prepared, split);
  return split;
}

/** The prompt's sections as this request sends them: the memory context is the
 *  one the chat's head holds, not the one just built. */
export function sentSections(split: SplitPrompt | null, sections: readonly PromptSectionTelemetry[]): PromptSectionTelemetry[] {
  const head = new Map(split?.headSections.map((s) => [s.id, s.measurement]));
  return sections.map((s) => head.get(s.id) ?? s);
}

/**
 * The tail as the history row that carries it, or null when nothing rendered.
 *
 * It is a row OF THE CONVERSATION, not of one request: seeded right after the
 * user's message when the op starts (seed-messages.ts), saved with the turn
 * (recall-carry.ts withRecallCarried keeps it instead of building its own),
 * and replayed in that place on every later message. So the next message's
 * prompt starts with this one's, byte for byte. Sent per request instead, it
 * was dropped from the next one, and a hybrid model (qwen3.8, 2026-11-02),
 * which resumes only from checkpoints near the end of the last prompt, re-read
 * the whole 37k-token prompt for every message: 26-30 s before the first
 * word, against ~1 s to write the reply.
 */
export function recalledContextText(tail: string): string | null {
  const body = tail.trim();
  return body ? `${RECALLED_CONTEXT_OPEN}\n${body}\n${RECALLED_CONTEXT_CLOSE}` : null;
}

/** The whole trailing row: the recalled data, framed, then the message's
 *  notices in their own framing. Null when the op rendered neither. */
export function trailingRowText(split: Pick<SplitPrompt, "tail" | "notices">): string | null {
  const parts = [recalledContextText(split.tail), split.notices.trim()].filter(Boolean);
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** How the id of an op's own trailing row starts: the chat's earlier ones are other ops'. */
export function recallRowIdPrefix(opId: string): string {
  return `rc-${opId}-`;
}

export function splitPromptForStablePrefix(sections: readonly RenderedPromptSection[]): SplitPrompt {
  const head: RenderedPromptSection[] = [];
  const tail: string[] = [];
  const tailIds: string[] = [];
  const notices: string[] = [];
  const noticeIds: string[] = [];
  for (const section of sections) {
    const id = family(section.id);
    if (TRAILING_SECTION_IDS.has(id)) {
      tail.push(section.text);
      tailIds.push(section.id);
    } else if (NOTICE_SECTION_IDS.has(id)) {
      notices.push(section.text);
      noticeIds.push(section.id);
    } else {
      head.push(section);
    }
  }
  return { head: head.map((s) => s.text).join(""), headSections: head, tail: tail.join(""), tailIds, notices: notices.join(""), noticeIds };
}
