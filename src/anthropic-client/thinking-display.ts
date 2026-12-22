/**
 * What a Messages request asks to get back in its thinking blocks
 * (`thinking.display`), for the adaptive-thinking models.
 *
 * The newer models write the note they have for the user between tool calls
 * as a thinking block, not a text block (anthropicWritesProgressUpdates). With
 * `"summarized"` that note comes back with text, and so does the reasoning,
 * and nothing tells the two apart: the chat filed every note under its
 * collapsed Thinking block and keep-user-posted counted the step as silent. A
 * Fable 5.2 chat on 2026-12-21 (op_chat_turn_1c349ce226f94bda) had 79 steps,
 * text on 11, and wrote "port 5173 was held by another project's dev server,
 * so those screenshots showed the wrong app" where the user never saw it.
 *
 * `"updates"` is the API's answer: reasoning blocks come back empty and every
 * thinking block with text is a note for the user. It is the setting the
 * `claude` CLI sends on these models. It needs a beta, so a lane or platform
 * that refuses it gets `"summarized"` back for the rest of the process
 * (refusesProgressUpdates), which is how every request behaved before.
 *
 * The cost: on these models the reasoning summary is no longer returned, so
 * the chat's Thinking block has nothing to show for them. Thinking runs and is
 * billed the same under either value.
 *
 * A spoken reply (a voice turn) asks for `"summarized"` on every model. Voice
 * reads the reply's text aloud as it streams, so a note turned into text would
 * be read out between the tool calls: "the server is up, opening the page".
 * Left as a thinking block it stays with the reasoning, which voice never
 * speaks, as it did before the notes were asked for.
 */
import { anthropicWritesProgressUpdates } from "../anthropic-models.js";

export const PROGRESS_UPDATES_BETA = "thinking-display-updates-2026-08-18";

/** The whole text of the update that stands in for work a stop cut short
 *  (max_tokens, the context window, a stop sequence). The API's words, not
 *  the model's, so it is never shown as something the model told the user. */
export const INTERRUPTED_UPDATE = "This part of the response was interrupted before it finished.";

export type ThinkingDisplay = "updates" | "summarized";

let refused = false;

export function thinkingDisplayFor(model: string, spokenReply = false): ThinkingDisplay {
  return !spokenReply && !refused && anthropicWritesProgressUpdates(model) ? "updates" : "summarized";
}

/**
 * True when `errorText` is the API refusing the display value or its beta on a
 * request that asked for `"updates"`: from then on thinkingDisplayFor answers
 * `"summarized"`, and the caller sends this request again that way. A request
 * that did not ask for it, or any other 400, is not this.
 */
export function refusesProgressUpdates(display: ThinkingDisplay, status: number, errorText: string): boolean {
  if (display !== "updates" || status !== 400) return false;
  if (!/thinking[\w.]*\.display|thinking-display-updates|\bdisplay\b.*\bupdates\b|\bupdates\b.*\bdisplay\b/i.test(errorText)) return false;
  refused = true;
  return true;
}

export function resetThinkingDisplayForTest(): void {
  refused = false;
}
