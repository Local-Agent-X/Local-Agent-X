import { redactCredentials, redactLeaves } from "../security/index.js";

export interface DisplayCopyOptions {
  /** Mask the user's own messages too: for a copy that leaves their chat (an
   *  export, an app). In the chat itself their words stay as they typed them. */
  userWords?: "masked";
}

/**
 * Stored chat content as a client may read it back, credentials masked as the
 * live stream masks them. What is stored is what the model saw, so every route
 * that returns any of it returns this copy (test/display-copy-routes.test.ts lists them): a
 * session with its messages and compaction checkpoint, one message in any
 * content shape, a tool call, a snippet, a run's report.
 *
 * A copy, for display only: nothing masked may be saved or sent to the model.
 * Cut text after this, never before: half a key is not recognizable.
 */
export function displayCopy<T>(stored: T, options: DisplayCopyOptions = {}): T {
  if (Array.isArray(stored)) return stored.map((item: unknown) => displayCopy(item, options)) as T;
  if (!stored || typeof stored !== "object") return redactLeaves(stored) as T;
  if ((stored as { role?: unknown }).role === "user" && options.userWords !== "masked") return stored;
  const { messages, ...rest } = stored as { messages?: unknown };
  if (!Array.isArray(messages)) return redactLeaves(stored) as T;
  return { ...(redactLeaves(rest) as object), messages: displayCopy(messages, options) } as T;
}

const SNIPPET_BEFORE = 50;
const SNIPPET_AFTER = 100;

/** The part of a stored message around `query` (lowercase), or null when it
 *  does not hold it. The whole message is masked first and searched again, so
 *  a cut never leaves half a key; a match inside a key shows the message's start. */
export function displaySnippet(message: { role?: unknown; content?: unknown }, query: string): string | null {
  const content = typeof message.content === "string" ? message.content : "";
  if (!content.toLowerCase().includes(query)) return null;
  const shown = message.role === "user" ? content : redactCredentials(content);
  const at = Math.max(0, shown.toLowerCase().indexOf(query));
  return shown.slice(Math.max(0, at - SNIPPET_BEFORE), at + query.length + SNIPPET_AFTER);
}
