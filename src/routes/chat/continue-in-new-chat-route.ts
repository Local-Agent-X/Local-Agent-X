import type { IncomingMessage, ServerResponse } from "node:http";

import { summarizeOldMessages } from "../../context-manager/compaction.js";
import { briefToSave, splitOpeningBriefs } from "../../context-manager/opening-rows.js";
import { ContinueInNewChatSchema, validateBody } from "../../route-schemas.js";
import type { ServerContext } from "../../server-context.js";
import { jsonResponse, safeParseBody } from "../../server-utils.js";
import { isEnforcedPlanMode } from "../../canonical-loop/public/plan-ledger.js";
import { boundAgentOf, continuesAgentChat } from "../../session/agent-binding.js";
import { chatGoesOnFrom } from "../../session/chat-goes-on.js";
import { isPrivateSession } from "../../session/private-session.js";
import { hasActiveTurn } from "../../session/turn-lock.js";
import { pinnedRequestOverrides } from "../../session/model-pin.js";
import { providerLabel, renewalTrouble } from "../../agent-request/unattended-provider.js";
import { resolveProviderContext } from "../../providers/resolve-provider-context.js";
import { asUsersTry } from "../../auth/renewal-outcome.js";
import { getSetting } from "../../settings.js";

const NO_PRIVATE_SUMMARY = "This chat is private, so only a model on this machine may summarize it, and none answered. Pick a local model for this chat and try again.";

const hasMessages = (ctx: ServerContext, id: string): boolean => ctx.getOrCreateSession(id).messages.length > 0;

/** Why no summary came back, as far as it is known: the chat's provider has no sign-in to ask with, or the call failed. */
async function whyNoSummary(sessionId: string): Promise<string> {
  if (isPrivateSession(sessionId)) return NO_PRIVATE_SUMMARY;
  if (await resolveProviderContext(sessionId) !== null) {
    return "No summary came back, so nothing was carried over. Check this computer's internet connection and try again.";
  }
  const provider = pinnedRequestOverrides(sessionId).providerOverride ?? getSetting<string>("provider") ?? "";
  return renewalTrouble(provider)
    ?? `The summary could not be written: ${provider ? providerLabel(provider) : "no AI provider"} ${provider ? "isn't" : "is"} connected. Connect it in Settings → AI & Models, then try again.`;
}

/**
 * POST /api/compact/continue — carry a long chat into a new one as a summary.
 *
 * Every message re-sends the whole conversation, so a chat past a few hundred
 * thousand tokens costs that much on each message and answers worse. Compact
 * keeps the chat and shortens it; this starts the new chat the browser just
 * made (`newSessionId`) with a summary of the old one as its leading `system`
 * row, the same shape /api/compact persists, and leaves the old chat as it was.
 */
export async function handleContinueInNewChatRoute(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
): Promise<boolean> {
  if (!(method === "POST" && url.pathname === "/api/compact/continue")) return false;
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);
  const parsed = validateBody(await safeParseBody(req), ContinueInNewChatSchema);
  if (!parsed.success) { json(400, { error: parsed.error }); return true; }
  const { sessionId, newSessionId } = parsed.data;
  if (sessionId === newSessionId) { json(400, { error: "the new chat must be a different chat" }); return true; }
  await ctx.flushSession(sessionId);
  if (hasActiveTurn(sessionId)) { json(200, { ok: false, reason: "A turn is running. Continue in a new chat when it finishes." }); return true; }
  const from = ctx.getOrCreateSession(sessionId);
  if (from.messages.length < 2) { json(200, { ok: false, reason: "Nothing to carry over yet." }); return true; }
  if (hasMessages(ctx, newSessionId)) { json(200, { ok: false, reason: "The new chat already has messages." }); return true; }
  // An agent's own chat keeps that agent's limits; it cannot take on another
  // chat's. One an earlier try of this route bound, and failed to save, may.
  if (boundAgentOf(newSessionId) && !continuesAgentChat(newSessionId)) { json(200, { ok: false, reason: "The new chat belongs to an agent." }); return true; }

  // A handoff brief keeps its own row beside the summary.
  const { briefs, rest } = splitOpeningBriefs(from.messages);
  const { summary, why } = await asUsersTry(async () => {
    const written = await summarizeOldMessages(rest, { sessionId });
    return { summary: written, why: written ? "" : await whyNoSummary(sessionId) };
  });
  if (!summary) { json(200, { ok: false, reason: why }); return true; }
  // A message sent in the new chat while the summary was written is kept.
  await ctx.flushSession(newSessionId);
  if (hasActiveTurn(newSessionId) || hasMessages(ctx, newSessionId)) { json(200, { ok: false, reason: "The new chat already has messages." }); return true; }
  const target = ctx.getOrCreateSession(newSessionId);
  const opening: typeof target.messages = [{
    role: "system",
    content: `[CONTINUED FROM AN EARLIER CHAT — its ${from.messages.length} messages, summarized]\n${summary}\n[END OF SUMMARY — the conversation continues here]`,
  }, ...structuredClone(briefs.map(briefToSave))];
  // Before the summary is in it: the new chat holds the old one's content.
  chatGoesOnFrom(sessionId, newSessionId, { messages: opening });
  // Into the chat held in memory only once it is on disk: a save that failed
  // must not leave a chat that has messages, which no retry could go into.
  const updatedAt = Date.now();
  ctx.sessionStore.save({ ...target, messages: opening, updatedAt });
  target.messages = opening;
  target.updatedAt = updatedAt;
  json(200, { ok: true, carried: from.messages.length, summaryChars: summary.length, planMode: isEnforcedPlanMode(newSessionId) });
  return true;
}
