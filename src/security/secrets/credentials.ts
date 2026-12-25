// ── Credential Redaction ──
// Masks secrets in tool output before they reach the LLM/chat.
// Pattern catalog lives in credential-patterns.ts — add new shapes there.

import type { ServerEvent } from "../../types.js";
import { CREDENTIAL_KEY_PATTERNS, redact } from "./credential-patterns.js";
import { isReferenceField, redactReference } from "./reference-fields.js";

/** Redact potential credentials from a string before it reaches chat/LLM. */
export function redactCredentials(text: string): string {
  return redact(text);
}

/**
 * Every string inside `value`, redacted; the shape is kept. A field that names
 * something to open or address stays usable (reference-fields.ts). A call's
 * arguments kept as JSON text are masked inside, value by value: masked as one
 * string they could lose the backslash of an escaped quote and no longer parse.
 */
export function redactLeaves(value: unknown, field = ""): unknown {
  if (typeof value === "string") {
    if (field === "arguments" || field === "args") return redactJsonText(value);
    return isReferenceField(field) ? redactReference(value) : redact(value);
  }
  if (Array.isArray(value)) return value.map((item) => redactLeaves(item, field));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactLeaves(v, k)]));
  }
  return value;
}

function redactJsonText(text: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return redact(text); }
  if (!parsed || typeof parsed !== "object") return redact(text);
  const masked = JSON.stringify(redactLeaves(parsed));
  return masked === JSON.stringify(parsed) ? text : masked;
}

/** A chat event as a client may see it: the text it carries (stream and
 *  reasoning text, tool args, progress and results, error text) with credentials masked.
 *  The one step every transport sends through (SSE, the chat socket and its
 *  replay, and the phone relay riding that socket), so no client gets a
 *  credential another client would have had masked. */
export function redactEventCredentials(event: ServerEvent): ServerEvent {
  switch (event.type) {
    case "stream":
    case "reasoning":
      if ("delta" in event && event.delta) return { ...event, delta: redact(event.delta) };
      if ("text" in event && event.text) return { ...event, text: redact(event.text) };
      return event;
    case "tool_start":
      return { ...event, args: redactLeaves(event.args) };
    case "tool_progress":
      return event.message ? { ...event, message: redact(event.message) } : event;
    case "tool_end":
      return event.result ? { ...event, result: redact(event.result) } : event;
    // An error's text is whatever the failing layer said, and a provider or
    // tool can quote the request it refused.
    case "error":
      return event.message ? { ...event, message: redact(event.message) } : event;
    default:
      return event;
  }
}

export { CREDENTIAL_KEY_PATTERNS, redact };
