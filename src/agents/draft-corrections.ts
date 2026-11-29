/**
 * What the user changed in an agent's draft before approving it becomes a note
 * of that agent's (memory/agent-notes.ts): the difference between what it
 * wrote and what the user sent is the clearest thing it can learn from. The
 * notes keep one section of these, newest last, a bounded number of them.
 *
 * Only text the draft carried is compared (a subject, a body, recipients).
 * Each side is clipped: the note is a pointer to how the user words things,
 * not a copy of the message. Written by the app, checked like every memory
 * write; a note the gate refuses is dropped, never retried.
 */
import { addAgentNote, agentNotesText } from "../memory/agent-notes.js";

const HEADING = "## What the user changed in my drafts";
const KEPT = 12;
const SIDE_CHARS = 160;

const asText = (value: unknown): string | undefined =>
  typeof value === "string" ? value : Array.isArray(value) && value.every((v) => typeof v === "string") ? (value as string[]).join(", ") : undefined;

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > SIDE_CHARS ? `${flat.slice(0, SIDE_CHARS - 1)}…` : flat;
};

/** One line per text argument the user changed; [] when they changed none. */
export function correctionLines(toolName: string, original: Record<string, unknown>, sent: Record<string, unknown>): string[] {
  const lines: string[] = [];
  for (const [key, was] of Object.entries(original)) {
    const before = asText(was);
    const after = asText(sent[key]);
    if (before === undefined || after === undefined || before === after) continue;
    lines.push(`- ${toolName}, ${key.replace(/_/g, " ")}: I wrote "${clip(before)}"; the user sent "${clip(after)}"`);
  }
  return lines;
}

/** The lines already under the section, oldest first. */
function keptLines(notes: string): string[] {
  const at = notes.indexOf(HEADING);
  if (at < 0) return [];
  const body = notes.slice(at + HEADING.length);
  const end = body.search(/\n#{1,2}\s/);
  return (end < 0 ? body : body.slice(0, end)).split("\n").map((line) => line.trim()).filter((line) => line.startsWith("- "));
}

/**
 * Record what the user changed in one approved draft. Resolves true when a
 * note was written. Never throws: this rides the user's answer.
 */
export async function noteDraftCorrection(agent: { id: string; name: string }, toolName: string, original: Record<string, unknown>, sent: Record<string, unknown>): Promise<boolean> {
  const fresh = correctionLines(toolName, original, sent);
  if (fresh.length === 0) return false;
  try {
    const lines = [...keptLines(agentNotesText(agent.id)), ...fresh].slice(-KEPT);
    await addAgentNote(agent.id, `${HEADING}\n${lines.join("\n")}`, { title: agent.name, source: "app:draft-correction" });
    return true;
  } catch {
    // The memory gate refused the text (it read as an instruction), or the
    // notes are full: the correction is not kept.
    return false;
  }
}
