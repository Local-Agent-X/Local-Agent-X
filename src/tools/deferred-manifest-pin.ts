/**
 * The deferred-tool manifest a chat keeps from message to message.
 *
 * The manifest names every tool not loaded into the request (the complement
 * of the loaded set, tool-prompt-builder.ts buildDeferredToolManifest), and it
 * sits in the system text. Rebuilt per message, it changed whenever the loaded
 * set did: a `tool_search` load, a by-name call, a model switch. On a local
 * runtime that re-read the whole prompt, tools and history included (7-10 s on
 * qwen4 at ~45k tokens, 2026-12-07), and on a cloud lane it moved the cached
 * prefix.
 *
 * So a chat keeps the manifest it was given while two things stay true:
 *  - every tool deferred now is named in it (nothing the model may need goes
 *    unlisted: a tool that leaves the loaded set forces a rebuild);
 *  - every tool it names is still nameable in this session (no tool the
 *    availability gate hid is advertised: one that goes away forces a rebuild).
 * A tool loaded since stays listed; the manifest's own text says such a tool is
 * called directly. A tool that appears mid-chat (a new MCP server) is not
 * listed until the next rebuild; tool_search finds it either way.
 *
 * The pin is kept on disk with the chat's other prompt pins
 * (context/session-prompt-pins.ts), so a restart does not rebuild it.
 */
import type { ToolDefinition } from "../types.js";
import { _resetSessionPromptPinsForTests, pinForSessionPrompt, sessionPromptPin } from "../context/session-prompt-pins.js";
import { buildDeferredToolManifest } from "./tool-prompt-builder.js";

const PIN_KEY = "deferred-manifest";

interface Pin {
  text: string;
  /** The tools the text names as deferred. */
  deferred: readonly string[];
}

function pinOf(sessionId: string): Pin | undefined {
  const pin = sessionPromptPin<Partial<Pin>>(sessionId, PIN_KEY);
  return pin && typeof pin.text === "string" && Array.isArray(pin.deferred) ? { text: pin.text, deferred: pin.deferred } : undefined;
}

function deferredNames(all: readonly ToolDefinition[], loaded: readonly ToolDefinition[]): Set<string> {
  const loadedNames = new Set(loaded.map((t) => t.name));
  return new Set(all.filter((t) => !loadedNames.has(t.name)).map((t) => t.name));
}

function stillHolds(pin: Pin, deferredNow: ReadonlySet<string>, nameable: ReadonlySet<string>): boolean {
  const named = new Set(pin.deferred);
  for (const name of deferredNow) if (!named.has(name)) return false;
  for (const name of pin.deferred) if (!nameable.has(name)) return false;
  return true;
}

/**
 * This message's manifest for the chat `sessionId`: the one it was given,
 * byte for byte, unless that one would leave a deferred tool unnamed or name a
 * tool this session can no longer reach. `all` is the session's nameable
 * catalog, `loaded` the request's schema. Without a session, built fresh.
 */
export function sessionDeferredManifest(
  sessionId: string | undefined,
  all: ToolDefinition[],
  loaded: ToolDefinition[],
): string {
  if (!sessionId) return buildDeferredToolManifest(all, loaded);
  const deferredNow = deferredNames(all, loaded);
  const pin = pinOf(sessionId);
  if (pin && stillHolds(pin, deferredNow, new Set(all.map((t) => t.name)))) return pin.text;
  const text = buildDeferredToolManifest(all, loaded);
  pinForSessionPrompt(sessionId, PIN_KEY, { text, deferred: [...deferredNow] } satisfies Pin);
  return text;
}

/** Test seam. */
export function _resetDeferredManifestPinsForTests(): void {
  _resetSessionPromptPinsForTests();
}
