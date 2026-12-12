// Chat history kept by coding agents, read in their own on-disk shapes:
// Claude Code's session transcripts (one JSONL file per session) and OpenAI
// Codex's rollouts (JSONL, two generations of record shape) and the items of
// its thread-history database.
//
// Each reader works one record at a time, so a caller can stream a file of
// hundreds of megabytes instead of holding it. Only what the person and the
// agent said to each other is kept. Tool calls, tool results, reasoning,
// progress commentary and the text the harness injects into a "user" turn
// (reminders, command output, task notifications, environment blocks) are the
// agent's working state, not memory.

import type { ParsedConversation, ParsedMessage } from "./parsers.js";

type Row = Record<string, unknown>;

const TITLE_CHARS = 60;

/** Blocks the harness wraps around or inside a real message; removed, the rest kept. */
const INJECTED_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<environment_context>[\s\S]*?<\/environment_context>/g,
  /<in-app-browser-context[\s\S]*?<\/in-app-browser-context>/g,
  /<image name=[^>]*>|<\/image>/g,
];

/** A "user" turn starting with one of these was written by the harness, not the person. */
const HARNESS_TURN = [
  "<task-notification", "<local-command-", "<command-name>", "<command-message>", "<command-args>",
  "<realtime_delegation", "<user_instructions>", "<turn_aborted>", "<permissions instructions>",
  "# AGENTS.md instructions", "[Request interrupted", "[external unsupported block",
  "Stop hook feedback", "Base directory for this skill", "Caveat: The messages below",
];

/** Codex puts the attachment list before the request itself under this heading. */
const CODEX_REQUEST_MARKER = "## My request for Codex:";

/** What the person wrote, with the harness's additions taken out; "" when the
 *  whole turn was the harness's. */
export function personText(raw: string): string {
  let text = raw;
  const marker = text.indexOf(CODEX_REQUEST_MARKER);
  if (marker >= 0) text = text.slice(marker + CODEX_REQUEST_MARKER.length);
  for (const block of INJECTED_BLOCKS) text = text.replace(block, "");
  text = text.trim();
  return HARNESS_TURN.some((p) => text.startsWith(p)) ? "" : text;
}

/** Text of the `text`-typed blocks (`text`, `input_text`, `output_text`) of a content list or string. */
function textBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      const block = b as Row;
      return typeof block?.text === "string" && /^(text|input_text|output_text)$/.test(String(block.type)) ? block.text : "";
    })
    .filter(Boolean).join("\n");
}

function timeOf(value: unknown): number | undefined {
  const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function message(role: ParsedMessage["role"], raw: string, timestamp?: number): ParsedMessage | null {
  const content = role === "user" ? personText(raw) : raw.trim();
  return content ? { role, content, ...(timestamp !== undefined ? { timestamp } : {}) } : null;
}

// ── Claude Code ──

/** True for a line that can hold a message, checked before parsing it: most
 *  bytes in a transcript are tool records that are skipped unread. */
export function mayBeClaudeCodeMessage(line: string): boolean {
  return line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"type":"human"');
}

/** The message in one transcript record, or null for everything else: tool
 *  traffic, thinking, sidechains (subagents), meta and compaction records,
 *  API error stand-ins and harness-written turns. Early transcripts named the
 *  person's turns "human". */
export function claudeCodeEntryMessage(entry: Row): ParsedMessage | null {
  if (entry.type !== "user" && entry.type !== "assistant" && entry.type !== "human") return null;
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly || entry.isApiErrorMessage) return null;
  const body = entry.message as Row | undefined;
  return message(entry.type === "assistant" ? "assistant" : "user", textBlocks(body?.content ?? entry.content), timeOf(entry.timestamp));
}

/** A title the person gave the session, from a `custom-title` record. */
export function claudeCodeEntryTitle(entry: Row): string | null {
  return entry.type === "custom-title" && typeof entry.customTitle === "string" && entry.customTitle.trim() ? entry.customTitle.trim() : null;
}

/** The id Claude Code gave the session, carried on every message record. */
export function claudeCodeSessionId(entry: Row): string | null {
  return typeof entry.sessionId === "string" && entry.sessionId ? entry.sessionId : null;
}

// ── Codex ──

/** Which generation of rollout a file is: older ones carry the conversation
 *  as `event_msg` user/agent messages, current ones only as `response_item`
 *  messages (beside `developer` and environment turns, dropped here). */
export type CodexRolloutShape = "events" | "items";

export function codexEntryShape(entry: Row): CodexRolloutShape | null {
  const payload = entry.payload as Row | undefined;
  if (entry.type === "event_msg" && (payload?.type === "user_message" || payload?.type === "agent_message")) return "events";
  if (entry.type === "response_item" && payload?.type === "message") return "items";
  return null;
}

export function codexEntryMessage(entry: Row, shape: CodexRolloutShape): ParsedMessage | null {
  const payload = (entry.payload ?? {}) as Row;
  const at = timeOf(entry.timestamp);
  if (shape === "events") {
    if (entry.type !== "event_msg" || typeof payload.message !== "string") return null;
    if (payload.type === "user_message") return message("user", payload.message, at);
    return payload.type === "agent_message" ? message("assistant", payload.message, at) : null;
  }
  if (entry.type !== "response_item" || payload.type !== "message") return null;
  if (payload.role === "assistant" && payload.phase === "commentary") return null; // progress chatter
  if (payload.role !== "user" && payload.role !== "assistant") return null;
  return message(payload.role, textBlocks(payload.content), at);
}

/** The session id from a rollout's `session_meta` record. */
export function codexSessionId(entry: Row): string | null {
  const payload = entry.payload as Row | undefined;
  if (entry.type !== "session_meta") return null;
  const id = payload?.id ?? payload?.session_id;
  return typeof id === "string" && id ? id : null;
}

/** One row of Codex's thread-history database (`thread_items.item_json`). */
export function codexHistoryItemMessage(item: Row, at?: number): ParsedMessage | null {
  if (item.type === "userMessage") return message("user", textBlocks(item.content), at);
  if (item.type !== "agentMessage" || item.phase === "commentary" || typeof item.text !== "string") return null;
  return message("assistant", item.text, at);
}

// ── Building the conversation ──

function titleFrom(messages: ParsedMessage[], fallback: string): string {
  const first = messages.find((m) => m.role === "user")?.content.split("\n").find((l) => l.trim())?.trim() ?? "";
  if (!first) return fallback;
  return first.length > TITLE_CHARS ? `${first.slice(0, TITLE_CHARS)}…` : first;
}

/**
 * A session as the ingest pipeline takes it. The id is the agent's own
 * session id, so the same session read again is the same conversation: one
 * that grew since the last import is indexed again in place (the pipeline
 * compares message counts), never stored twice.
 */
export function codingSession(
  source: "claude-code" | "codex-cli",
  sessionId: string,
  messages: ParsedMessage[],
  title?: string | null,
): ParsedConversation | null {
  if (!messages.some((m) => m.role === "user")) return null;
  const label = source === "claude-code" ? "Claude Code session" : "Codex session";
  return {
    id: `${source}-${sessionId}`,
    title: title?.trim() || titleFrom(messages, label),
    messages,
    createTime: messages.find((m) => m.timestamp !== undefined)?.timestamp,
    source,
  };
}

function jsonLines(content: string): Row[] {
  const out: Row[] = [];
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (entry && typeof entry === "object") out.push(entry as Row);
    } catch { /* a torn last line or a malformed record */ }
  }
  return out;
}

/** A whole Claude Code transcript held as text (one file handed to memory_ingest). */
export function parseClaudeCode(content: string, fallbackId: string): ParsedConversation[] {
  const messages: ParsedMessage[] = [];
  let sessionId: string | null = null;
  let title: string | null = null;
  for (const entry of jsonLines(content)) {
    sessionId ??= claudeCodeSessionId(entry);
    title = claudeCodeEntryTitle(entry) ?? title;
    const m = claudeCodeEntryMessage(entry);
    if (m) messages.push(m);
  }
  const convo = codingSession("claude-code", sessionId ?? fallbackId, messages, title);
  return convo ? [convo] : [];
}

/** A whole Codex rollout held as text. */
export function parseCodexCLI(content: string, fallbackId: string): ParsedConversation[] {
  const entries = jsonLines(content);
  const shapes = new Set(entries.map(codexEntryShape));
  const shape: CodexRolloutShape = shapes.has("events") ? "events" : "items";
  const sessionId = entries.map(codexSessionId).find(Boolean) ?? fallbackId;
  const messages = entries.map((e) => codexEntryMessage(e, shape)).filter((m): m is ParsedMessage => m !== null);
  const convo = codingSession("codex-cli", sessionId, messages);
  return convo ? [convo] : [];
}
