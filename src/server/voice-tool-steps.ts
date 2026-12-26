/**
 * What the desktop page is told about a spoken turn's tool calls, so its status
 * line can name the step in flight (public/js/chat-voice-turn-now.js). A spoken
 * turn's events never reach the chat socket, so without these the page showed
 * the first spoken sentence and then nothing for as long as the tools ran: two
 * minutes, on 2026-12-25.
 *
 * Only what one line needs: the tool, its id, and its short arguments. A call's
 * result stays off the frame, as does the long text of a file it writes.
 */
import type { ServerEvent } from "../types.js";
import { redactEventCredentials } from "../security/secrets/credentials.js";
import type { VoiceToolStep } from "../voice/voice-session/index.js";

/** Longest argument a status line can use (toolSummary cuts at 60). */
const MAX_ARG_CHARS = 200;

/** The arguments a line can name: plain values, text cut short. */
function shortArgs(args: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (typeof args !== "object" || args === null) return out;
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") out[key] = value.slice(0, MAX_ARG_CHARS);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
  }
  return out;
}

/** The step a turn event is, or null when it is not one to show. */
export function voiceToolStep(event: ServerEvent): VoiceToolStep | null {
  if (event.type !== "tool_start" && event.type !== "tool_end") return null;
  // The sphere's decoration, not work.
  if (event.toolName === "voice_visual") return null;
  const call = { toolName: event.toolName, ...(event.toolCallId ? { toolCallId: event.toolCallId } : {}) };
  if (event.type === "tool_end") return { type: "tool_end", ...call };
  // Masked whole, then cut: a cut key would no longer be recognised as one.
  const masked = redactEventCredentials(event);
  return { type: "tool_start", ...call, args: shortArgs("args" in masked ? masked.args : undefined) };
}
