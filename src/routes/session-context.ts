/**
 * GET /api/sessions/<id>/context — how full a chat's context is, and whether it
 * can be compacted by hand now. The phone asks before it draws its gauge and
 * its Compact button; the desktop's own gauge is told as rounds run.
 *
 *   { known: true, percentage, level, usedTokens, maxTokens, model,
 *     turnRunning, compacting, canCompact, reason?, planUsage }
 *   { known: false, model, turnRunning, compacting, canCompact, reason?, planUsage }
 *
 * `planUsage`: how much is left of the plan the chat's model runs on, or why
 * that is not known (providers/plan-usage.ts). It is the account's, not the
 * chat's, so the 404 for a chat with nothing in it yet carries it too.
 * `?plan=1` says somebody opened it: old numbers a provider has to be asked for
 * are asked for then, in the background, and `planUsage.refreshing` says so.
 * `planUsage.warning` names days ("tonight", "Sunday") in the viewer's time
 * zone, which the `X-Time-Zone` header says ("America/Chicago").
 *
 * With the last round the provider counted also comes
 *   breakdown?: { id, label, tokens }[]
 * what it was spent on, largest first, adding up to `usedTokens`
 * (context-manager/context-breakdown.ts). Free space is not in it. Absent when
 * that was not worked out: an estimated figure, or a reading kept from before.
 * `?detail=1` (the desktop's Overview) adds
 *   detail?: { messages: { id, label, tokens, count }[], tool_results: … }
 * the finer split of those two parts, by kind of message and by tool.
 *
 * `compacting`: the chat is being shortened now, by hand from any device or by
 * its own turn, and what it is asked waits for that.
 *
 * The number is the desktop gauge's: the last round the provider counted
 * (canonical-loop/session-context-reading.ts), or, when that is gone (a compact,
 * another model), the estimate the gauge starts a turn with: the conversation
 * plus what this chat's requests carry around it. With neither,
 * or for a model whose window nobody has measured, nothing true can be said and
 * `known` is false. `model` is the chat's model now. Reading it calls no model
 * and changes nothing of the chat.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import { isValidSessionId, jsonResponse } from "../server-utils.js";
import { sessionContextReading, type SessionContextReading } from "../canonical-loop/public/context-reading.js";
import { contextBreakdown, contextDetail, conversationSpend, type ContextPart } from "../context-manager/context-breakdown.js";
import { applyCheckpoint } from "../context-manager/checkpoint-history.js";
import { effectiveContextWindow } from "../context-manager/effective-window.js";
import { resolveContextWindow } from "../context-manager/model-windows.js";
import { resolveAnthropicTransport } from "../context-manager/resolve-transport.js";
import { getContextStatus, measuredContextStatus, type ContextStatus } from "../context-manager/status.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
import { planUsageOf, refreshOldPlanUsage } from "../providers/plan-usage.js";
import type { ProviderId } from "../providers/provider-ids.js";
import { PROVIDERS } from "../providers/registry.js";
import { sanitizeHistory } from "../providers/sanitize.js";
import { compactRefusal } from "../session/compact-refusal.js";
import { isCompacting } from "../session/compaction-hold.js";
import { isPrivateSession } from "../session/private-session.js";
import { hasActiveTurn } from "../session/turn-lock.js";
import { chatModelChoice, defaultModelChoice } from "./settings/session-model.js";

interface ChatModel { provider: string; model: string }

const CONTEXT_PATH = /^\/api\/sessions\/([^/]+)\/context$/;

const TIME_ZONE_HEADER = "x-time-zone";

export async function handleSessionContextRoute(
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ServerContext,
): Promise<boolean> {
  const id = method === "GET" ? CONTEXT_PATH.exec(url.pathname)?.[1] : undefined;
  if (id === undefined) return false;
  if (!isValidSessionId(id)) { jsonResponse(res, 400, { error: "Invalid session ID" }, req); return true; }
  await ctx.flushSession(id);
  // Loaded, not getOrCreateSession: that makes a chat of any id it is asked for.
  const session = ctx.sessionStore.load(id);
  const turnRunning = hasActiveTurn(id);
  const chat = chatModel(id, ctx);
  if (url.searchParams.get("plan") === "1") refreshOldPlanUsage(chat.provider, chat.model); // not waited for
  const timeZone = req.headers[TIME_ZONE_HEADER];
  const planUsage = planUsageOf(chat.provider, chat.model, Date.now(), typeof timeZone === "string" ? timeZone : undefined);
  // A new chat's first turn may run before anything of it is saved.
  if (!session && !turnRunning) { jsonResponse(res, 404, { error: `Session not found: ${id}`, planUsage }, req); return true; }

  const reading = currentReading(id, session, chat);
  const status = reading ? measuredContextStatus(reading) : session && await estimatedStatus(session, chat);
  const reason = compactRefusal(id, session);
  jsonResponse(res, 200, {
    ...(status
      ? { known: true, percentage: status.percentage, level: status.level, usedTokens: status.usedTokens, maxTokens: status.maxTokens, ...spentOn(reading, status.usedTokens, url.searchParams.get("detail") === "1" ? session : undefined) }
      : { known: false }),
    model: chat.model || reading?.askedModel || "",
    turnRunning,
    compacting: isCompacting(id),
    canCompact: reason === null,
    ...(reason === null ? {} : { reason }),
    planUsage,
  }, req);
  return true;
}

/** What the reading's round was spent on. `session`: with the finer split too. */
function spentOn(reading: SessionContextReading | null, usedTokens: number, session: Session | null | undefined): { breakdown?: ContextPart[]; detail?: ReturnType<typeof contextDetail> } {
  if (!reading?.spend) return {};
  const breakdown = contextBreakdown(reading.spend, usedTokens);
  if (breakdown.length === 0) return {};
  if (session === undefined) return { breakdown };
  // Which tools the results are of is kept in memory only
  // (session-context-reading.ts). After a restart the chat itself says it.
  const resultsByTool = reading.spend.resultsByTool ?? (session ? conversationSpend(sentView(session, reading.model)).resultsByTool : {});
  return { breakdown, detail: contextDetail({ ...reading.spend, resultsByTool }, breakdown) };
}

/** The conversation a turn on `model` would send. */
function sentView(session: Session, model: string): ReturnType<typeof applyCheckpoint> {
  return applyCheckpoint(sanitizeHistory(session.messages), session.compactionCheckpoint, effectiveContextWindow(model));
}

/** The model the chat runs on now, as its picker shows it. */
function chatModel(id: string, ctx: ServerContext): ChatModel {
  const hasCreds = (p: ProviderId): boolean =>
    PROVIDERS[p].auth.hasCredential({ secretsStore: ctx.secretsStore, configOpenAIKey: ctx.config.openaiApiKey });
  return chatModelChoice(id, defaultModelChoice(isLocalOnlyMode() || isPrivateSession(id), hasCreds)).current;
}

/** The last measurement, when it is of this conversation on this model. */
function currentReading(id: string, session: Session | null, chat: ChatModel): SessionContextReading | null {
  const reading = sessionContextReading(id, session);
  if (!reading) return null;
  // A chat started over under the same id (a messaging thread) is another conversation.
  if (session && reading.measuredAt < session.createdAt) return null;
  const sameModel = (!chat.provider || reading.askedProvider === chat.provider) && (!chat.model || reading.askedModel === chat.model);
  return sameModel ? reading : null;
}

/** The estimate a turn starts the gauge with (run-chat-turn/prepare-and-route.ts
 *  emitContextStatus), or null when what this chat's requests carry around the
 *  conversation is not known (canonical-loop/session-baseline.ts): the
 *  conversation alone reads far below it. */
async function estimatedStatus(session: Session, chat: ChatModel): Promise<ContextStatus | null> {
  if (!chat.model || resolveContextWindow(chat.model).provenance === "floor") return null;
  // Imported on use: the module pulls in the turn loop.
  const { sessionOverheadTokens } = await import("../canonical-loop/index.js");
  const baseline = sessionOverheadTokens(session.id, chat.provider, chat.model);
  if (baseline === null) return null;
  // "anthropic-api" runs on a key saved in LAX and nothing else (auth/auth-provider.ts).
  const transport = resolveAnthropicTransport(chat.provider === "anthropic-api" ? "secrets-store" : "oauth");
  return getContextStatus(sentView(session, chat.model), chat.model, undefined, transport, baseline);
}
