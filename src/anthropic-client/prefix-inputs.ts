// Whether the prompt in front of a chat's conversation is still the one its
// next message will send, for the cache keep-alive (cache-keep-alive.ts).
//
// A keep-alive replays the chat's last request to keep its cached prefix
// alive while the person is away. The next real request rebuilds that prefix:
// its system prompt from config/system-prompt.md and config/agent-rules.md
// (re-read on every message), its model and tools from settings, and its
// memory and per-message riders. If any of that comes out different, the
// next request reads the cache only up to the change and writes the rest
// again, and every keep-alive in between was paid for nothing. Two facts
// decide it, without rebuilding the prompt:
//
//   - THE REQUEST HEAD: everything a request carries besides its messages.
//     If it differed between the chat's last two requests, this chat's prefix
//     moves from one message to the next (memory or riders in the system
//     prompt, a tool set chosen per message), and the next one will not match
//     either. The first request of a chat has nothing to compare and is warmed.
//   - THE FILES IT IS BUILT FROM: the modified time and size of the prompt
//     files and of settings.json, taken when the request is answered and again
//     when a keep-alive is due. Any change, a settings save that touched
//     nothing in the prompt included, skips the keep-alive.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { platformRoot } from "../platform-root.js";
import { settingsPath } from "../settings.js";

/** The files the next request's prompt is built from, besides the session. */
function prefixInputFiles(): string[] {
  const config = join(platformRoot(), "config");
  return [join(config, "system-prompt.md"), join(config, "agent-rules.md"), settingsPath()];
}

/** The prompt files' and settings' modified times and sizes, as one string. */
export function prefixInputsStamp(): string {
  return prefixInputFiles().map((path) => {
    try {
      const st = statSync(path);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "-";
    }
  }).join("|");
}

/** Sessions remembered; a chat past this many since is warmed as new. */
const MAX_SESSIONS = 500;
const lastHead = new Map<string, string>();

function headOf(body: Record<string, unknown>): string {
  const { messages: _messages, stream: _stream, max_tokens: _maxTokens, ...head } = body;
  return createHash("sha1").update(JSON.stringify(head)).digest("hex");
}

/** Record a chat's answered request; true when its head differs from the
 *  chat's previous request's. */
export function noteRequestHead(sessionId: string, body: Record<string, unknown>): boolean {
  const head = headOf(body);
  const previous = lastHead.get(sessionId);
  lastHead.delete(sessionId);
  lastHead.set(sessionId, head);
  if (lastHead.size > MAX_SESSIONS) lastHead.delete(lastHead.keys().next().value!);
  return previous !== undefined && previous !== head;
}

export function _resetPrefixInputsForTests(): void {
  lastHead.clear();
}
