/**
 * The last turn of each chat the profile pass could not be asked about, kept over a restart as
 * ids only and read back from the chat's own transcript. Kept only while the turn is provably
 * clean, since what a session read from outside is remembered by this process alone
 * (data-lineage/external.ts); read back, every row from that turn on is judged again.
 */
import { policyRowOf } from "../tool-registry.js";
import { noteTurnOwed } from "../providers/waiting-work.js";
import type { Session } from "../types.js";
import { unattendedPromotionBlocker } from "./end-of-turn-promotion.js";
import type { EndOfTurnContext } from "./end-of-turn-write.js";
import type { MemoryIndex } from "./index-core.js";
import { rowsContainUntrustedMarker } from "./promotion-gate.js";
import { messageProvenance } from "./session-message-provenance.js";

interface Row { role?: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string } }> }

function textOf({ content }: Row): string {
  if (typeof content === "string") return content.trim();
  return Array.isArray(content) ? content.map((part: { text?: unknown }) => (typeof part?.text === "string" ? part.text : "")).join("").trim() : "";
}

/** Keep the turn, or nothing when it could not be read back as the same words, or must not be learned from. */
export function keepHeldTurn(ctx: EndOfTurnContext): void {
  const said = (ctx.turnMessages as Row[] | null)?.find((row) => row.role === "user");
  const id = said && textOf(said) === ctx.userMessage.trim() ? messageProvenance(said)?.id : undefined;
  noteTurnOwed(ctx.sessionId, id !== undefined && unattendedPromotionBlocker(ctx) === null ? id : null);
}

/** The turn as it stands in the chat; null when it is gone or is not clean. */
export function heldTurnFrom(session: Session, messageId: string, memory: MemoryIndex): EndOfTurnContext | null {
  const at = session.messages.findIndex((message) => messageProvenance(message)?.id === messageId);
  if (at < 0) return null;
  const since = session.messages.slice(at) as Row[];
  const readOutside = since.some((row) => row.tool_calls?.some((call) => policyRowOf(call.function?.name ?? "")?.externalContent === true));
  if (readOutside || rowsContainUntrustedMarker(since)) return null;
  const next = since.findIndex((row, i) => i > 0 && row.role === "user");
  const reply = since.slice(1, next < 0 ? undefined : next).filter((row) => row.role === "assistant").map(textOf).filter(Boolean).pop();
  return reply ? { sessionId: session.id, userMessage: textOf(since[0]), assistantReply: reply, turnMessages: since, memory } : null;
}
