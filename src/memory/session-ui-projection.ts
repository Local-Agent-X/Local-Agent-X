/**
 * Stored transcript → what the chat shows.
 *
 * Split out of session-message-log.ts: that
 * module owns reading and writing the log on disk; this owns the separate
 * question of which rows a PERSON should see and how a turn's assistant
 * fragments collapse into one bubble.
 */
import { searchesOn } from "../providers/provider-search-history.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { Session, ToolBlockRecord, ToolResultStatus } from "../types.js";
import { isHarnessRow } from "../harness-rows.js";
import { markSentBy, sentByOf, type SentBy } from "../sent-by.js";
import { piecesStandIn } from "../session/typed-parts.js";
import { isSlashCommandExpansion, userAuthoredRequest } from "../slash-commands.js";
import { parseResultHeader } from "../tools/result-helpers.js";
import { messageProvenance } from "./session-message-provenance.js";
import { turnFiles } from "../workspace/named-files.js";
import { displayCopy } from "../session/display-copy.js";
import type { TurnFileRef } from "../broker-transport/vendor/turn-files.js";
import { LAX_SEARCH_TOOL, PROVIDER_SEARCH_RESULT } from "../providers/provider-web-search.js";
import { mediaRefOf, toolMessageBlock, toolMessageMedia, toolMessageMetadata, toolMessageStatus, type ToolEndMedia } from "../tool-execution/tool-message-carry.js";

/**
 * The metadata a reloaded tool card renders from — the same bag the live
 * tool_end carries. The persisted `_metadata` (the tool message's carry,
 * message-convert.ts) is the whole answer, with the `_block` record's scalars
 * (layer / clearable / scope / quarantine) over it, since those are what the
 * block notice keys on. A row written before either existed still carries the
 * header's scalars for a block. Absent all three, the block is invisible on
 * reload, which is how the 2026-09-27 quarantine lost its control.
 */
function metadataOf(message: ChatCompletionMessageParam, block: ToolBlockRecord | undefined, rendered: string): Record<string, unknown> | undefined {
  const carried = toolMessageMetadata(message);
  if (block) {
    const { reason: _reason, notice: _notice, recovery: _recovery, ...md } = block;
    return { ...carried, ...md };
  }
  if (carried) return carried;
  const header = parseResultHeader(rendered);
  if (!header || header.status !== "blocked") return undefined;
  return header.meta;
}

/** The tool-result text a reloaded card carries. Cut at a line boundary: the
 *  chat scans it for `workspace/images/<file>` and `/images/<file>`, and a
 *  path cut mid-name became a second, broken image preview (2026-10-17). The
 *  live reducer (public/js/chat-stream-reducer.js) cuts the same way. A cut
 *  row says so (`resultCut`) and names its call (`toolCallId`), which is what
 *  "Show all output" reads the whole result by (routes/chat-tool-call.ts).
 *  Pass it masked text: a key cut in half is no longer recognizable. */
export const UI_TOOL_RESULT_MAX_CHARS = 500;
export function uiToolResultText(result: string): string {
  return result.length > UI_TOOL_RESULT_MAX_CHARS
    ? result.slice(0, UI_TOOL_RESULT_MAX_CHARS).replace(/[^\n]*$/, "")
    : result;
}

/** When a message was said, in epoch ms, for the chat's time dividers; absent
 *  when the log does not know (a row whose recorded time is a later save's). */
function saidAt(message: object): number | undefined {
  const known = messageProvenance(message);
  if (!known?.createdAt || known.timeUnknown) return undefined;
  const at = Date.parse(known.createdAt);
  return Number.isFinite(at) ? at : undefined;
}

type HandoffNotice = { id: string; kind: "handoff"; folder: string; brief: string; status: "offered" };

/**
 * The "Continue in Code mode" notice a code_handoff call put on its turn. Live,
 * the code_handoff event draws it; that event lives only in the open tab, so
 * a reloaded chat lost the button and the only way left into Code mode forked
 * the whole chat with no brief and no project (2026-11-20). The offer is in
 * the result's metadata; a row recorded before that carries it in its args.
 */
function handoffNoticeOf(callId: string, name: string, args: Record<string, unknown>, status: ToolResultStatus, metadata: Record<string, unknown> | undefined): HandoffNotice | null {
  if (name !== "code_handoff" || status !== "ok") return null;
  const h = (metadata?.handoff ?? args) as { folder?: unknown; brief?: unknown };
  if (typeof h.folder !== "string" || typeof h.brief !== "string" || !h.folder || !h.brief) return null;
  return { id: `ch-${callId}`, kind: "handoff", folder: h.folder, brief: h.brief, status: "offered" };
}

/**
 * UI projection of a Session. Same model state, different shape: drops
 * `tool` rows, replaces `tool_calls` on assistants with a synthetic
 * `_tools` array the chat renderer turns into expandable tool cards.
 * Compaction summary stays as a leading `system` message (the UI knows
 * how to render that).
 *
 * Why a separate projection: model state and display state have different
 * requirements. The model needs full tool_calls / tool_result structure
 * across turns to chain follow-ups. The UI needs the visible conversation
 * plus enough tool-call breadcrumbs to rebuild the tool cards a returning
 * user expects to see (without this they vanish on chat-switch+back, when
 * hydrateChat overwrites the client-side `_tools`).
 *
 * Frontend-facing API endpoints serve this projection. Model-facing code
 * paths (`prepareAgentRequest`, `seedOpMessages`) read the rich form.
 */
/**
 * What the reader sees for a turn's boundary row, or undefined for any other
 * row. A stopped or errored turn is saved with an assistant row whose text is
 * a note to the MODEL ("[The previous assistant turn ended with an error …
 * explain the error to the user …]", run-chat-turn/canonical-run.ts); shown
 * as is, a reloaded chat read it as the assistant talking (2026-12-16). An
 * error reads as the live reply showed it, "Error: <message>"; a stop adds no
 * text: the person stopped it themself, or a limit did and its notice rides
 * beside the reply (stopNoteOf), as it did live.
 */
function boundaryRowText(m: ChatCompletionMessageParam): string | undefined {
  const row = m as { _error?: { message?: unknown } };
  const end = turnEndOf(m);
  if (end === "stopped") return "";
  if (end === "error") {
    return typeof row._error?.message === "string" && row._error.message ? `Error: ${row._error.message}` : "Error.";
  }
  return undefined;
}

/** How a boundary row's turn ended, as the live reply records it (`_turnEnd`,
 *  public/js/chat-stream-finalize.js): the reloaded reply draws its unfinished
 *  step stopped and says how to pick up (public/js/chat-progress.js). */
function turnEndOf(m: ChatCompletionMessageParam): "error" | "stopped" | undefined {
  const row = m as { _error?: unknown; _interrupted?: unknown };
  if (row._interrupted === true) return "stopped";
  if (row._error && typeof row._error === "object") return "error";
  return undefined;
}

/** The live reply's stop notice (`_stopNote`, public/js/chat-stream-finalize.js). */
interface StopNote { reason: string; debug: string | null; firedBy: string | null }

/** The notice of the limit that stopped a boundary row's turn (time, iterations,
 *  spend), kept on the row by run-chat-turn/canonical-run.ts. Without it a
 *  reloaded chat drew a turn the time limit cut as one the person stopped, and
 *  with no step list it drew nothing at all. */
function stopNoteOf(m: ChatCompletionMessageParam): StopNote | undefined {
  const note = (m as { _stopNote?: { reason?: unknown; debug?: unknown; firedBy?: unknown } })._stopNote;
  if (!note || typeof note.reason !== "string" || !note.reason) return undefined;
  const text = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
  return { reason: note.reason, debug: text(note.debug), firedBy: text(note.firedBy) };
}

/** What a user row says of its writer to the page, in the fields the page keeps on
 *  a row it sent itself (public/js/chat-send.js), so sending it again after a
 *  reload says the same: nothing for what the user typed or said whole; the typed
 *  pieces; or that none of it is theirs. Pieces no longer in the text as it is
 *  shown count as none. */
function sentAgainAs(by: SentBy, shown: unknown): { _composedByApp?: true; _typedParts?: string[] } {
  if (by.parts) return { _typedParts: piecesStandIn(by.parts, typeof shown === "string" ? shown : "") ? by.parts : [] };
  return by.who === "owner" ? {} : { _composedByApp: true };
}

export function projectSessionForUI(session: Session): Session {
  // Index tool rows by tool_call_id so we can attach results to the
  // assistant that triggered them. JSONL preserves order, so the latest
  // result for a given id is authoritative.
  const toolResults = new Map<string, { content: string; status: ToolResultStatus; metadata?: Record<string, unknown>; media?: ToolEndMedia }>();
  for (const m of session.messages) {
    if (m.role !== "tool") continue;
    const content = typeof m.content === "string" ? m.content : "";
    if (m.tool_call_id) {
      toolResults.set(m.tool_call_id, {
        content,
        status: toolMessageStatus(m),
        metadata: metadataOf(m, toolMessageBlock(m), content),
        media: mediaRefOf(toolMessageMedia(m)),
      });
    }
  }

  // afterBlock: the text block a call came after (null: before any), as the
  // live page stamps it (public/js/chat-stream-reducer.js toolStartEntry).
  type ToolEvent = { type: "start" | "end"; name: string; toolCallId?: string; afterBlock?: string | null; resultCut?: true; args?: Record<string, unknown>; result?: string; allowed?: boolean; status?: ToolResultStatus; metadata?: Record<string, unknown>; media?: ToolEndMedia };
  type TextBlock = { id: string; type: "text"; text: string };
  type UIAssistant = ChatCompletionMessageParam & { _tools?: ToolEvent[]; _blocks?: TextBlock[]; _notices?: HandoffNotice[]; _at?: number; _files?: TurnFileRef[]; _turnEnd?: "error" | "stopped"; _stopNote?: StopNote };

  const messages: ChatCompletionMessageParam[] = [];
  // One assistant bubble per turn — the SAME shape the live UI persists
  // (promoteLiveToMessages emits one row per turn carrying ALL of the turn's
  // tool events in a single `_tools` array). The model often emits several
  // `assistant` entries for one turn (one carrying tool_calls, another carrying
  // narration text, a third the final answer); an earlier projection flushed a
  // separate bubble at EACH text entry, so a reloaded turn showed a little
  // "Agent activity" bar under every step instead of one long-running bar.
  // Accumulate BOTH the text fragments and the tool breadcrumbs across the
  // whole turn and emit exactly one consolidated bubble at the turn boundary.
  //
  // One bubble is not one heap. The turn's order is kept beside it, in the
  // live page's own shape: each step's text is a block (`_blocks`) and each
  // call names the block it came after, so a reopened reply draws its calls,
  // and the pictures they looked at, between the words they ran between
  // (the owner, 2026-12-31: "all the screen shots are gathered at the end vs
  // where they shoulda been in chat"). Without it every call of a two-hour
  // turn sat in one group under all of its text.
  let pendingTools: ToolEvent[] = [];
  let pendingText: string[] = [];
  const lastBlock = (): string | null => (pendingText.length > 0 ? `b${pendingText.length}` : null);
  let pendingNotices: HandoffNotice[] = [];
  // The bubble is dated by the turn's first assistant row: when the reply began.
  let pendingAt: number | undefined;
  let pendingEnd: "error" | "stopped" | undefined;
  let pendingStopNote: StopNote | undefined;
  const flushTurn = () => {
    // A turn a limit stopped before it said or did anything still has a reply:
    // the notice. One stopped by hand with nothing in it has none, and how it
    // ended is not the next reply's.
    if (pendingTools.length === 0 && pendingText.length === 0 && pendingStopNote === undefined) { pendingEnd = undefined; return; }
    const out: UIAssistant = { role: "assistant", content: pendingText.join("\n\n") };
    if (pendingTools.length > 0) out._tools = pendingTools;
    // Only a turn that has both: text alone, or calls alone, has no order to keep.
    if (pendingTools.length > 0 && pendingText.length > 0) out._blocks = pendingText.map((text, i) => ({ id: `b${i + 1}`, type: "text", text }));
    if (pendingNotices.length > 0) out._notices = pendingNotices;
    if (pendingAt !== undefined) out._at = pendingAt;
    if (pendingEnd !== undefined) out._turnEnd = pendingEnd;
    if (pendingStopNote !== undefined) out._stopNote = pendingStopNote;
    // The files the turn sent and its reply names, as its live `done` carried
    // them (a device reloading the chat draws the same ones).
    const delivered = pendingTools.flatMap((t) => (t.type === "end" && t.media ? [{ tool: t.name, ...t.media }] : []));
    if (pendingText.length > 0 || delivered.length > 0) out._files = turnFiles(out.content as string, delivered);
    messages.push(out);
    pendingTools = [];
    pendingText = [];
    pendingNotices = [];
    pendingAt = undefined;
    pendingEnd = undefined;
    pendingStopNote = undefined;
  };

  for (const m of session.messages) {
    if (m.role === "tool") continue;
    // Harness rows (nudges) live in the transcript for the MODEL. The person
    // never said them, so the chat never shows them.
    if (isHarnessRow(m)) continue;
    if (m.role === "user") {
      // User message ends the prior assistant turn — flush its one bubble
      // (tools-only turns still emit, as an empty-content assistant with the
      // activity bar) before pushing the prompt.
      flushTurn();
      const at = saidAt(m);
      // A slash command is stored as its expansion (the whole skill body the
      // model follows); the chat shows what the user typed, "/greenfield ...".
      const typed = typeof m.content === "string" && isSlashCommandExpansion(m.content)
        ? userAuthoredRequest(m.content) : undefined;
      // A copy: the stored message is what providers are sent.
      const sentIds = messageProvenance(m)?.sentIds;
      const by = sentByOf(m);
      messages.push(at === undefined && typed === undefined && !sentIds && !by ? m : ({
        ...markSentBy({ ...m }, undefined),
        ...(by ? sentAgainAs(by, typed ?? m.content) : {}),
        // The device that sent the message knows it by these (vendor/message-ids.ts).
        ...sentIds,
        ...(typed === undefined ? {} : { content: typed }),
        ...(at === undefined ? {} : { _at: at }),
      } as ChatCompletionMessageParam));
      continue;
    }
    if (m.role === "assistant") {
      if (pendingTools.length === 0 && pendingText.length === 0) pendingAt = saidAt(m);
      // The provider's own searches in this step, before the calls it made
      // from what they found (canonical-loop/chat-runner/provider-search-events.ts).
      for (const args of searchesOn(m)) {
        pendingTools.push({ type: "start", name: LAX_SEARCH_TOOL, afterBlock: lastBlock(), args });
        pendingTools.push({ type: "end", name: LAX_SEARCH_TOOL, allowed: true, result: PROVIDER_SEARCH_RESULT, status: "ok" });
      }
      // A step's words come after what the provider searched to write them,
      // and before the calls the step made.
      const text = boundaryRowText(m) ?? (typeof m.content === "string" ? m.content : "");
      if (text) pendingText.push(text);
      const tcalls = (m as unknown as { tool_calls?: Array<{ id: string; function?: { name: string; arguments: string } }> }).tool_calls;
      if (Array.isArray(tcalls)) {
        for (const tc of tcalls) {
          const name = tc.function?.name || "tool";
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(tc.function?.arguments || "{}"); } catch {}
          const callId = tc.id ? { toolCallId: tc.id } : {};
          pendingTools.push({ type: "start", name, ...callId, afterBlock: lastBlock(), args });
          const { content: result, status, metadata, media } = toolResults.get(tc.id) ?? { content: "", status: "ok" as const };
          const shown = uiToolResultText(displayCopy(result));
          pendingTools.push({ type: "end", name, ...callId, allowed: true, result: shown, ...(result.length > UI_TOOL_RESULT_MAX_CHARS ? { resultCut: true as const } : {}), status, ...(metadata ? { metadata } : {}), ...(media ? { media } : {}) });
          const handoff = handoffNoticeOf(tc.id, name, args, status, metadata);
          if (handoff) pendingNotices.push(handoff);
        }
      }
      pendingEnd = turnEndOf(m) ?? pendingEnd;
      pendingStopNote = stopNoteOf(m) ?? pendingStopNote;
      continue;
    }
    // Non-user/assistant/tool row (e.g. a system message mid-thread): it ends
    // the current turn's accumulation, then passes through in place.
    flushTurn();
    messages.push(m);
  }
  flushTurn();
  return { ...session, messages };
}
