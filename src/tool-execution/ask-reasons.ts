/**
 * Why a call asks, as the user reads it on the card and in the inbox: the
 * reasons its gates wrote, and for one no gate worded (the setting's own ask,
 * a memory save) the words of ask-texts.ts with who is asking. What the model
 * is told about a refused call is its caller's.
 */
import { getActiveProfile, type WorkOf } from "../approval-decision.js";
import { chatProfileFor } from "../autonomy/chat-profile.js";
import { boundAgentLabel, boundAgentOf } from "../session/agent-binding.js";
import { whyAsked } from "./ask-texts.js";
import { isFloor } from "./owner-yes.js";
import type { Ask } from "./standing-asks.js";

/** Whose rule asks: the personal agent's by its name, or the setting the user chose. */
export function whoAsks(sessionId: string | undefined, work: WorkOf): string {
  if (boundAgentOf(sessionId) !== undefined) return boundAgentLabel(sessionId)?.name ?? "This agent";
  const setting = `Your ${getActiveProfile(sessionId, work).name} setting`;
  return chatProfileFor({ sessionId, ...work }) ? `${setting} for this chat` : setting;
}

/** Every reason, each once: a floor's first, for the inbox clips a long text. */
export function everyReason(asks: readonly Ask[], who: string): string {
  const said = [...asks].sort((a, b) => Number(isFloor(b.kind)) - Number(isFloor(a.kind))).map((ask) => ask.reason ?? whyAsked(ask, who));
  return [...new Set(said)].join(" ");
}
