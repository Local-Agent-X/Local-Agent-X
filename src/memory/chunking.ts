/**
 * Memory Chunking — text splitting strategies for the memory system.
 *
 * Two strategies:
 *   1. Line-based (chunkText)
 *   2. Conversation-pair (for chat sessions — preserves Q+A semantic units)
 * Which kind of memory is cut which way is chunk-documents.ts.
 */

import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isHarnessRow } from "../harness-rows.js";
import { senderOf, senderOfStart } from "./message-sender.js";
import { readLegacySessionBlob, readSessionLogRows, sessionLogDate, sessionLogMeta } from "./session-log-rows.js";
import { withChunkProvenance } from "./search-helpers.js";
import { createHash } from "node:crypto";
import type { ChunkMetadata, MessageSender } from "./types.js";
import { stripHarnessScaffolding } from "../sanitize.js";

// Re-export the Chunk shape used by memory.ts (avoid circular import)
export interface ChunkData {
  path: string;
  source: string;
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
  metadata?: ChunkMetadata;
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: number;
  /** Provenance from the session row (session-message-provenance). */
  id?: string;
  createdAt?: string;
  timeUnknown?: true;
  /** A user-role message that is not, or not all, the user's (message-sender.ts). */
  sender?: MessageSender;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ── Line-based chunking (for markdown / non-conversation files) ──

export function chunkText(
  content: string,
  path: string,
  source: string,
  maxChunkChars: number,
  overlapChars: number,
  metadata?: ChunkMetadata,
): ChunkData[] {
  const lines = content.split("\n");
  const chunks: ChunkData[] = [];

  let currentText = "";
  let currentStart = 1;
  let currentChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    currentText += (currentText ? "\n" : "") + line;
    currentChars += line.length + 1;

    if (currentChars >= maxChunkChars || i === lines.length - 1) {
      if (currentText.trim()) {
        chunks.push({
          path, source, startLine: currentStart, endLine: i + 1,
          text: currentText, hash: sha256(currentText), metadata,
        });
      }

      if (i < lines.length - 1) {
        // Not slice(-0), which is the whole text: with no overlap every later
        // chunk repeated everything before it, one more chunk per line.
        const overlapText = overlapChars > 0 ? currentText.slice(-overlapChars) : "";
        const overlapLines = overlapText ? overlapText.split("\n").length : 0;
        currentStart = i + 2 - overlapLines;
        currentText = overlapText;
        currentChars = overlapText.length;
      } else {
        currentText = "";
        currentChars = 0;
        currentStart = i + 2;
      }
    }
  }

  return chunks;
}

// ── Conversation-pair chunking (for chat sessions) ──

const MAX_PAIR_CHARS = 3200; // ~800 tokens — one Q+A pair
const USER_PREFIX_LEN = 200; // chars of user question kept as prefix when splitting long answers

/**
 * Chunk a conversation as Q+A pairs.
 * Each user message + following assistant message(s) = one chunk.
 * Preserves the semantic unit of "question → answer."
 */
export function chunkConversationPairs(
  messages: ConversationMessage[],
  path: string,
  source: string,
  metadata: ChunkMetadata,
  maxPairChars = MAX_PAIR_CHARS,
): ChunkData[] {
  const pairs = buildPairs(messages);
  const chunks: ChunkData[] = [];

  for (let i = 0; i < pairs.length; i++) {
    const pair = pairs[i];
    const provenance: ChunkMetadata = pair.provenance ? { ...metadata, ...pair.provenance } : metadata;
    const sentBy = (sender: MessageSender | undefined): ChunkMetadata => sender ? { ...provenance, sender } : provenance;
    const text = formatPair(pair.user, pair.assistant);

    if (text.length <= maxPairChars) {
      chunks.push({
        path, source, startLine: i + 1, endLine: i + 1,
        text, hash: sha256(text), metadata: sentBy(pair.sender),
      });
    } else {
      // Split long assistant responses at paragraph boundaries
      const userPrefix = pair.user.slice(0, USER_PREFIX_LEN);
      const pairMeta = sentBy(senderOfStart(pair.user, pair.sender, USER_PREFIX_LEN));
      const paragraphs = pair.assistant.split(/\n\n+/);
      let buffer = "";

      for (const para of paragraphs) {
        const candidate = buffer ? buffer + "\n\n" + para : para;
        if (formatPair(userPrefix, candidate).length > maxPairChars && buffer) {
          // Flush buffer as a chunk
          chunks.push({
            path, source, startLine: i + 1, endLine: i + 1,
            text: formatPair(userPrefix, buffer), hash: sha256(formatPair(userPrefix, buffer)), metadata: pairMeta,
          });
          buffer = para;
        } else {
          buffer = candidate;
        }
      }
      if (buffer.trim()) {
        chunks.push({
          path, source, startLine: i + 1, endLine: i + 1,
          text: formatPair(userPrefix, buffer), hash: sha256(formatPair(userPrefix, buffer)), metadata: pairMeta,
        });
      }
    }
  }

  return chunks;
}

interface ConversationPair {
  user: string;
  assistant: string;
  /** What this exchange's messages say about when and where it happened. */
  provenance?: Partial<ChunkMetadata>;
  sender?: MessageSender;
}

/** A pair's provenance: its messages' ids, and the opening message's time —
 *  exact when the row knows it, otherwise flagged so the session date reads
 *  as approximate. Nothing when the messages carry no provenance at all
 *  (callers that pass plain messages). */
function pairProvenance(opening: ConversationMessage, replies: ConversationMessage[]): Partial<ChunkMetadata> | undefined {
  const ids = [opening, ...replies].map((m) => m.id).filter((id): id is string => !!id);
  const out: Partial<ChunkMetadata> = {};
  if (ids.length) out.message_ids = ids;
  if (opening.createdAt && !opening.timeUnknown) {
    out.datetime = opening.createdAt;
    out.date = opening.createdAt.slice(0, 10);
  } else if (opening.timeUnknown) {
    out.date_approx = true;
  }
  return Object.keys(out).length ? out : undefined;
}

function buildPairs(messages: ConversationMessage[]): ConversationPair[] {
  const pairs: ConversationPair[] = [];
  let i = 0;

  while (i < messages.length) {
    if (messages[i].role === "user") {
      const opening = messages[i];
      const userContent = opening.content;
      const replies: ConversationMessage[] = [];
      let assistantContent = "";
      i++;
      // Collect all following assistant messages
      while (i < messages.length && messages[i].role === "assistant") {
        replies.push(messages[i]);
        assistantContent += (assistantContent ? "\n\n" : "") + messages[i].content;
        i++;
      }
      const provenance = pairProvenance(opening, replies);
      if (assistantContent) {
        pairs.push({ user: userContent, assistant: assistantContent, provenance, sender: opening.sender });
      } else {
        // User message with no response — still worth storing
        pairs.push({ user: userContent, assistant: "(no response)", provenance, sender: opening.sender });
      }
    } else {
      // Orphan assistant message (no preceding user message)
      pairs.push({ user: "(system)", assistant: messages[i].content, provenance: pairProvenance(messages[i], []) });
      i++;
    }
  }

  return pairs;
}

function formatPair(user: string, assistant: string): string {
  return `[user] ${user}\n\n[assistant] ${assistant}`;
}

// ── Session extraction ──

interface SessionData {
  messages: Array<{ role: string; content: unknown }>;
  createdAt?: number;
  title?: string;
}

/**
 * Extract user/assistant message pairs from an Agent X session file.
 *
 * Accepts either the new `.jsonl` format (one row per line, first row is
 * meta, subsequent rows are messages) or the legacy `.json` blob format.
 * If the caller passes a `.json` path that no longer exists (post
 * migration), transparently falls back to the `.jsonl` sibling.
 */
export function extractSessionPairs(sessionPath: string): ConversationMessage[] {
  let session: SessionData | null = null;

  if (sessionPath.endsWith(".jsonl")) {
    session = parseJsonlSession(sessionPath);
  } else {
    // Legacy `.json` path — try the file directly first, then fall back
    // to a `.jsonl` sibling for post-migration callers that still pass
    // the old extension.
    session = readLegacySessionBlob(sessionPath) as SessionData | null
      ?? parseJsonlSession(sessionPath.replace(/\.json$/, ".jsonl"));
  }
  if (!session || !session.messages || !Array.isArray(session.messages)) return [];

  const messages: ConversationMessage[] = [];
  for (const msg of session.messages) {
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    // A nudge wears role:"user" but the person never said it — pairing on it
    // would embed harness prose as a durable memory and shift every pair after.
    if (isHarnessRow(msg as Parameters<typeof isHarnessRow>[0])) continue;
    const raw = typeof msg.content === "string"
      ? msg.content.trim()
      : Array.isArray(msg.content)
        ? msg.content.filter((p: unknown) => typeof p === "string").join(" ").trim()
        : "";
    // Strip harness scaffolding (<system-reminder> blocks, anti-loop nudges)
    // before this content reaches consolidation (dream.ts) or the searchable
    // index (universal-index.ts) — it's harness-injected, not authored, and
    // must never be mined into a durable fact. Single chokepoint for every
    // transcript consumer. A pair that's nothing but scaffolding drops out
    // via the existing min-length guard.
    const content = stripHarnessScaffolding(raw);
    if (!content || content.length < 3) continue;
    const prov = msg as { id?: string; createdAt?: string; timeUnknown?: true };
    const sender = senderOf(msg as ChatCompletionMessageParam, content);
    messages.push({
      role: msg.role as "user" | "assistant", content,
      ...(prov.id ? { id: prov.id } : {}),
      ...(typeof prov.createdAt === "string" ? { createdAt: prov.createdAt } : {}),
      ...(prov.timeUnknown ? { timeUnknown: true as const } : {}),
      ...(sender ? { sender } : {}),
    });
  }

  return messages;
}

function parseJsonlSession(path: string): SessionData | null {
  const rows = readSessionLogRows(path);
  if (!rows) return null;
  const meta = sessionLogMeta(rows);
  const messages: Array<{ role: string; content: unknown; id?: string; createdAt?: string; timeUnknown?: true }> = [];
  for (const row of rows) {
    if (row.kind === "msg" && row.message && typeof row.message.role === "string") {
      // The whole message, not a role/content copy: the copy dropped the
      // harness tag, so extractSessionPairs' isHarnessRow check never fired for
      // a .jsonl session — every nudge and carried-recall row was indexed as
      // "[user] …", and a recall row between the user's message and the reply
      // left the message paired with "(no response)" (eval, 2026-10-13).
      messages.push({ ...row.message, content: row.message.content, id: row.id, createdAt: row.createdAt, timeUnknown: row.timeUnknown });
    }
  }
  return {
    messages,
    title: typeof meta?.title === "string" ? meta.title : undefined,
    createdAt: typeof meta?.createdAt === "number" ? meta.createdAt : undefined,
  };
}

/**
 * The chunks of a session transcript, with their provenance — the ONE way a
 * session becomes search chunks. The sync pass (index-sync), the transcript
 * indexer (universal-index) and the post-save live pass (session-helpers)
 * each used to pair and date a session their own way, and the live pass
 * wrote a second copy of every exchange under a virtual path; a message
 * could surface twice, dated twice. Each chunk carries the session's
 * identity and start date, and from its messages' rows their ids and the
 * exact time the exchange began (or `date_approx` when that is not known).
 */
export function buildSessionChunks(path: string, sessionId: string): ChunkData[] {
  const messages = extractSessionPairs(path);
  if (messages.length < 2) return [];
  const metadata = withChunkProvenance("session", {
    source_type: "agent-x-session",
    session_id: sessionId,
    date: sessionLogDate(path),
  });
  return chunkConversationPairs(messages, path, "session", metadata);
}
