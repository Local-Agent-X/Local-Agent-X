// What a stored chat offered, read back from the call that offered it.
//
// A client draws an offer (start this chat, continue in Code mode, answer with
// this button) from a display copy, whose text may be masked. So the client
// names the offer, by its chat and its call, and the server reads the real one
// here. Read from the call's arguments, not its result's metadata: the
// metadata is masked when the row is saved (tool-execution/tool-message-carry.ts).
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { redactLeaves } from "../security/secrets/index.js";
import { redactKnownSecrets } from "../sanitize.js";
import { handoffOf, type CodeHandoff } from "../tools/code-handoff-tool.js";
import { sessionOfferOf, type SessionOffer } from "../tools/session-start-tool.js";
import { wrapUpOf } from "../tools/wrap-up.js";

type Messages = readonly ChatCompletionMessageParam[];

/** The arguments of every call to `tool` in the chat, newest first. */
function* callsTo(messages: Messages, tool: string): Generator<{ callId: string; args: Record<string, unknown> }> {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const call of [...m.tool_calls].reverse()) {
      if (call.type !== "function" || call.function.name !== tool) continue;
      try {
        const args: unknown = JSON.parse(call.function.arguments || "{}");
        if (args && typeof args === "object" && !Array.isArray(args)) yield { callId: call.id, args: args as Record<string, unknown> };
      } catch { /* a call cut off mid-arguments offered nothing */ }
    }
  }
}

/** The offer `callId` made; or, for a client that sends no id, the newest one
 *  whose display copy is what the client sent back. */
function offerNamed<T>(messages: Messages, tool: string, read: (args: Record<string, unknown>) => T | null, callId: string | undefined, shown: (offer: T) => boolean): T | null {
  for (const call of callsTo(messages, tool)) {
    if (callId !== undefined && call.callId !== callId) continue;
    const offer = read(call.args);
    if (offer && (callId !== undefined || shown(offer))) return offer;
  }
  return null;
}

/** `text` as a client was shown it, when it was masked on the way. */
function shownAs(text: string): string {
  return redactLeaves(redactLeaves(redactKnownSecrets(text))) as string;
}

/** Whether text a client sent back had been masked before it was shown. */
export function carriesMask(...texts: unknown[]): boolean {
  return texts.some((t) => typeof t === "string" && t.includes("[REDACTED"));
}

export interface OfferReference {
  /** The call that made the offer. Absent from a client that does not send it. */
  callId?: string;
}

/** The chat a session_start card offered. */
export function storedSessionOffer(messages: Messages, ref: OfferReference, posted: SessionOffer | null): SessionOffer | null {
  if (ref.callId === undefined && !carriesMask(posted?.title, posted?.brief, posted?.folder)) return null;
  return offerNamed(messages, "session_start", sessionOfferOf, ref.callId, (offer) => shownAs(offer.title) === posted?.title && shownAs(offer.brief) === posted?.brief);
}

/** The folder and brief a code_handoff button offered, or null when no call in
 *  the chat made that offer: what a client sent is never used in its place. */
export function storedHandoff(messages: Messages, sessionId: string, ref: OfferReference, posted: { folder?: unknown; brief?: unknown }): CodeHandoff | null {
  const read = (args: Record<string, unknown>) => { const h = handoffOf(args, sessionId); return "error" in h ? null : h; };
  return offerNamed(messages, "code_handoff", read, ref.callId, (h) =>
    [h.folder, shownAs(h.folder)].includes(String(posted.folder)) && [h.brief, shownAs(h.brief)].includes(String(posted.brief)));
}

/** A tap on a recap's answer button, as a chat frame carries it. */
interface RecapAnswer { callId: string; option: number }

function parseRecapAnswer(raw: unknown): RecapAnswer | null {
  const a = (raw ?? {}) as { callId?: unknown; option?: unknown };
  return typeof a.callId === "string" && a.callId && Number.isInteger(a.option) && (a.option as number) >= 0 ? { callId: a.callId, option: a.option as number } : null;
}

/** What a message says: a tap on a recap's answer button says that button's
 *  words as the agent wrote them, anything else what was sent. The chat is read
 *  only for a message that needs it. */
export function messageText(readMessages: () => Messages, rawAnswer: unknown, posted: string): string {
  const answer = parseRecapAnswer(rawAnswer);
  return answer || carriesMask(posted) ? storedRecapAnswer(readMessages(), answer, posted) ?? posted : posted;
}

/** The words of a recap's answer button. For a client that sends only the
 *  label it drew, `posted`, the newest recap's label that was shown so. */
function storedRecapAnswer(messages: Messages, answer: RecapAnswer | null, posted: string): string | null {
  if (answer) return offerNamed(messages, "wrap_up", wrapUpOf, answer.callId, () => true)?.actions?.[answer.option] ?? null;
  if (!carriesMask(posted)) return null;
  for (const call of callsTo(messages, "wrap_up")) {
    const label = wrapUpOf(call.args)?.actions?.find((action) => shownAs(action) === posted.trim());
    if (label) return label;
  }
  return null;
}
