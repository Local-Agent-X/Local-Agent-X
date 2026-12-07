/**
 * A personal agent's notes: one evolving NOTES.md per agent, what it has
 * learned about how the user wants its jobs done ("sign off with Cheers",
 * "never book before 9am"). The same evolving-markdown engine as the project
 * brief (project-brief.ts), namespaced per agent.
 *
 * Who writes it: the agent itself (the agent_note tool, through the memory
 * promotion gate like every model-written memory), the user (the Notes
 * section of the agent's settings), and the app, when the user changed one of
 * the agent's drafts before approving it (agents/approval-record.ts).
 *
 * Where it lives: <lax data dir>/agent-notes/<agent id>/NOTES.md, OUTSIDE the
 * memory folder the index walks. One agent's notes are read into that agent's
 * prompt and nowhere else: they are never indexed, so they cannot surface in
 * another chat's recall or another agent's search.
 *
 * Every write goes through writeMemorySafely (injection scoring, secret
 * redaction, an overwrite history); every read re-checks the text, because the
 * notes ride every turn of the agent and a poisoned note would be a standing
 * instruction.
 */
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { safeReadTextFile } from "./utils.js";
import { writeMemorySafely } from "./write-safely.js";
import { dedupeProfileMarkdown } from "./personality.js";
import { checkMemoryTaint, stripHtmlComments } from "../sanitize.js";
import { createInternalMemoryContext, type MemoryPromotionContext } from "./promotion-gate.js";
import { createLogger } from "../logger.js";

const logger = createLogger("memory.agent-notes");

const NOTES_FILE = "NOTES.md";
/** The promotion target every write of an agent's notes is checked against. */
export const AGENT_NOTES_TARGET = "memory:agent-notes";
/** The file itself is kept under this; a longer one is refused on write. */
export const AGENT_NOTES_MAX_CHARS = 8000;
/** The notes ride every turn, so the prompt takes at most this much of them. */
export const AGENT_NOTES_CONTEXT_MAX_CHARS = 3000;

function safeAgentId(agentId: string): string | null {
  const id = (agentId || "").trim();
  return id && /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

export function agentNotesPath(agentId: string): string | null {
  const id = safeAgentId(agentId);
  return id ? join(getLaxDir(), "agent-notes", id, NOTES_FILE) : null;
}

/** The notes as stored, for the user's editor; "" when there are none. */
export function agentNotesText(agentId: string): string {
  const path = agentNotesPath(agentId);
  return path && existsSync(path) ? (safeReadTextFile(path) || "").trim() : "";
}

/** The notes as they may enter the agent's prompt: comments stripped, and
 *  nothing at all when the text reads as an injected instruction. */
export function readAgentNotes(agentId: string): string | null {
  const cleaned = stripHtmlComments(agentNotesText(agentId)).trim();
  if (!cleaned) return null;
  const taint = checkMemoryTaint(cleaned);
  if (!taint.safe) {
    logger.warn(`agent notes ${agentId} failed the taint check: ${taint.reason}; not loaded`);
    return null;
  }
  return cleaned;
}

/** Past the cap the prompt gets the head and the newest sections, cut at line breaks. */
export function notesForContext(notes: string, max: number = AGENT_NOTES_CONTEXT_MAX_CHARS): string {
  if (notes.length <= max) return notes;
  const headEnd = notes.lastIndexOf("\n", Math.floor(max * 0.4));
  const head = notes.slice(0, headEnd > 0 ? headEnd : Math.floor(max * 0.4));
  const tailFrom = notes.indexOf("\n", notes.length - (max - head.length));
  const tail = notes.slice(tailFrom >= 0 ? tailFrom + 1 : notes.length - (max - head.length));
  return `${head}\n\n[${notes.length - head.length - tail.length} characters of your notes are not shown here. They are over ${max} characters: `
    + `when you next add one, re-record long sections shorter (a re-recorded heading replaces the old one).]\n\n${tail}`;
}

// One writer at a time per agent, so the agent, the app and the user's editor
// merge instead of overwriting each other. Single process: an in-memory chain.
const chains = new Map<string, Promise<unknown>>();

function withAgentLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(agentId) ?? Promise.resolve()).then(fn, fn);
  chains.set(agentId, run.catch(() => {}));
  return run;
}

function write(path: string, content: string, promotion: MemoryPromotionContext): void {
  if (content.length > AGENT_NOTES_MAX_CHARS) {
    throw new Error(`the notes would be ${content.length}/${AGENT_NOTES_MAX_CHARS} characters: re-record long sections shorter before adding more`);
  }
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
  // An agent's notes are its own working rules, kept with the user's yes.
  writeMemorySafely({ content, source: "tool", target: path, mode: "overwrite", promotion, assistantRules: true });
}

/**
 * Merge a note into an agent's notes. `change` is markdown: a `##` section, a
 * corrected line. A repeated heading replaces its earlier version, so the
 * notes move toward how things are now. `promotion` is the write's standing:
 * the agent's own tool call carries the one the pipeline stamped; the app's
 * own notes omit it and are written as internal memory. Returns the notes.
 */
export async function addAgentNote(agentId: string, change: string, opts: { title: string; promotion?: MemoryPromotionContext; source?: string }): Promise<string> {
  const path = agentNotesPath(agentId);
  if (!path) throw new Error(`Invalid agent id: ${agentId}`);
  const addition = (change || "").trim();
  if (!addition) throw new Error("a note needs some text");
  return withAgentLock(agentId, async () => {
    const current = agentNotesText(agentId);
    let combined = current ? `${current}\n\n${addition}` : addition;
    // A top-level heading, so `##` sections group and replace under it.
    if (!/^#\s+/m.test(combined)) combined = `# ${opts.title.trim()}'s notes\n\n${combined}`;
    const merged = dedupeProfileMarkdown(combined);
    write(path, merged, opts.promotion ?? createInternalMemoryContext(addition, AGENT_NOTES_TARGET, opts.source ?? "app:agent-notes"));
    return merged;
  });
}

/** The user's own edit of the whole text (the Notes section). Empty removes them. */
export async function replaceAgentNotes(agentId: string, content: string): Promise<string> {
  const path = agentNotesPath(agentId);
  if (!path) throw new Error(`Invalid agent id: ${agentId}`);
  const next = (content || "").trim();
  return withAgentLock(agentId, async () => {
    if (!next) { forgetAgentNotes(agentId); return ""; }
    write(path, next, createInternalMemoryContext(next, AGENT_NOTES_TARGET, "user:agent-notes"));
    return agentNotesText(agentId);
  });
}

/** Remove an agent's notes (the user emptied them, or deleted the agent). */
export function forgetAgentNotes(agentId: string): void {
  const path = agentNotesPath(agentId);
  if (path && existsSync(dirname(path))) rmSync(dirname(path), { recursive: true, force: true });
}

/** Test-only: clear the per-agent lock map. */
export function _resetAgentNotesLocksForTest(): void {
  chains.clear();
}
