// Per-session snapshots of prompt sections whose bytes churn without a
// meaningful change — app-manifest file counts move whenever the agent writes
// files. Frozen for the session so the system prompt stays a byte-stable
// prompt-cache / KV-cache prefix across messages, and across a restart
// (session-prompt-pins.ts keeps them on disk); a new session picks up the
// current values. Rule text (AGENTS.md) is deliberately NOT snapshotted: an
// edit must govern the very next message, and it only breaks the cache when
// it actually changes.
import { _resetSessionPromptPinsForTests, pinForSessionPrompt, sessionPromptPin } from "./session-prompt-pins.js";

const pinKey = (sectionId: string): string => `section:${sectionId}`;

export async function snapshotForSession(
  sessionId: string | undefined,
  sectionId: string,
  read: () => Promise<string>,
): Promise<string> {
  if (!sessionId) return read();
  const cached = sessionPromptPin<string>(sessionId, pinKey(sectionId));
  if (typeof cached === "string") return cached;
  const text = await read();
  pinForSessionPrompt(sessionId, pinKey(sectionId), text);
  return text;
}

export function _resetSessionSnapshotsForTests(): void {
  _resetSessionPromptPinsForTests();
}
