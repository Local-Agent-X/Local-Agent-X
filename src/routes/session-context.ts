/**
 * GET /api/sessions/<id>/context — how full a chat's context is, and whether it
 * can be compacted by hand now. The phone asks before it draws its gauge and
 * its Compact button; the desktop's own gauge is told as rounds run.
 *
 *   { known: true, percentage, level, usedTokens, maxTokens, model,
 *     turnRunning, compacting, canCompact, reason? }
 *   { known: false, model, turnRunning, compacting, canCompact, reason? }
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
 * and changes nothing.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ServerContext } from "../server-context.js";
import type { Session } from "../types.js";
import { isValidSessionId, jsonResponse } from "../server-utils.js";
import { sessionContextReading, type SessionContextReading } from "../canonical-loop/public/context-reading.js";
import { applyCheckpoint } from "../context-manager/checkpoint-history.js";
import { effectiveContextWindow } from "../context-manager/effective-window.js";
import { resolveContextWindow } from "../context-manager/model-windows.js";
import { resolveAnthropicTransport } from "../context-manager/resolve-transport.js";
import { getContextStatus, measuredContextStatus, type ContextStatus } from "../context-manager/status.js";
import { isLocalOnlyMode } from "../local-only-policy.js";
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
  // A new chat's first turn may run before anything of it is saved.
  if (!session && !turnRunning) { jsonResponse(res, 404, { error: `Session not found: ${id}` }, req); return true; }

  const chat = chatModel(id, ctx);
  const reading = currentReading(id, session, chat);
  const status = reading ? measuredContextStatus(reading) : session && await estimatedStatus(session, chat);
  const reason = compactRefusal(id, session);
  jsonResponse(res, 200, {
    ...(status
      ? { known: true, percentage: status.percentage, level: status.level, usedTokens: status.usedTokens, maxTokens: status.maxTokens }
      : { known: false }),
    model: chat.model || reading?.askedModel || "",
    turnRunning,
    compacting: isCompacting(id),
    canCompact: reason === null,
    ...(reason === null ? {} : { reason }),
  }, req);
  return true;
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
  const sent = applyCheckpoint(sanitizeHistory(session.messages), session.compactionCheckpoint, effectiveContextWindow(chat.model));
  return getContextStatus(sent, chat.model, undefined, transport, baseline);
}
