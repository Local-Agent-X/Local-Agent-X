import { join } from "node:path";
import type { ServerContext } from "../../../server-context.js";
import type { ServerEvent } from "../../../types.js";
import type { PreparedAgentRequest } from "../../../agent-request/types.js";
import type { ChannelKind } from "../../../agent-request/types.js";
import type { ChatMode } from "../../../session/mode.js";
import { asUsersTry } from "../../../auth/renewal-outcome.js";
import { createLogger } from "../../../logger.js";
import { hiddenForSession } from "../../../tool-registry.js";
import { pinnedRequestOverrides } from "../../../session/model-pin.js";

const logger = createLogger("routes.chat.prepare");

export interface PrepareInput {
  sessionId: string;
  message: string;
  sessionMessages: unknown[];
  attachments: Array<{ name: string; url: string; isImage: boolean }>;
  ctx: ServerContext;
  channel?: ChannelKind;
  bridgeContext?: string;
  skipMemory?: boolean;
  /** How long the chat sat quiet before this message (ms since its last turn
   *  ended); absent on a new chat. A long gap makes this message a new request
   *  that may recall other chats (memory/manager.ts NEW_REQUEST_GAP_MS). */
  quietForMs?: number;
  maxHistory?: number;
  /** The session's stored checkpoint, so the old part of the conversation is
   *  sent as the SAME summary bytes every message. */
  compactionCheckpoint?: { summary: string; coversThrough: number };
  /** The session's mode (session/mode.ts). */
  mode?: ChatMode;
  /** The owner sent this message: their own try, which waits for no renewal (auth/renewal-outcome.ts). */
  isOwnersTry?: boolean;
}

export async function preparePerTurnRequest(input: PrepareInput): Promise<PreparedAgentRequest> {
  const { sessionId, message, sessionMessages, attachments, ctx } = input;
  const { prepareAgentRequest } = await import("../../../agent-request/index.js");
  const prepStart = Date.now();
  // The chat's own model, when it has one; else the settings default.
  const prepare = (): Promise<PreparedAgentRequest> => prepareAgentRequest({
    ...pinnedRequestOverrides(sessionId),
    channel: input.channel ?? "web",
    message, sessionMessages: sessionMessages as Parameters<typeof prepareAgentRequest>[0]["sessionMessages"], sessionId,
    config: ctx.config, dataDir: ctx.dataDir,
    memoryIndex: ctx.memoryIndex, memoryManager: ctx.memoryManager, integrations: ctx.integrations,
    secretsStore: ctx.secretsStore,
    allAgentTools: ctx.allAgentTools, bridgeTools: ctx.bridgeTools,
    attachments, uploadsDir: join(ctx.dataDir, "uploads"),
    bridgeContext: input.bridgeContext,
    skipMemory: input.skipMemory,
    quietForMs: input.quietForMs,
    maxHistory: input.maxHistory,
    compactionCheckpoint: input.compactionCheckpoint,
    mode: input.mode,
  });
  const prepared = await (input.isOwnersTry ? asUsersTry(prepare) : prepare());
  logger.info(`[timing] prepareAgentRequest ${Date.now() - prepStart}ms (sess=${sessionId.slice(0, 16)})`);
  console.log(`[chat-diag] prepared sess=${sessionId.slice(-8)} provider=${prepared.provider} model=${prepared.model || "EMPTY"} hasKey=${!!prepared.apiKey}`);
  // A chat on a cloud model frees the local model the last local chat held
  // (another local model moves the hold itself, in resolve-target).
  if (prepared.provider !== "local") {
    const { endChatModelResidency } = await import("../../../local-runtimes/residency.js");
    endChatModelResidency();
  }
  return prepared;
}

/**
 * Emit a context_status event so the chat-bar gauge reflects actual
 * prompt size BEFORE the agent runs. Fan out to BOTH transports —
 * SSE clients (HTTP/curl) and messaging event sinks get `emitSse`; WS clients (the
 * chat UI, which uses sseSink=null) get `ctx.chatWs.emit`. Until this
 * dual-emit was added, WS clients never saw a fresh context_status
 * unless compaction fired, so the bottom-of-chat gauge stayed at the
 * 0K/128K fallback for every normal turn. (chat-status-bar.js falls
 * back to that placeholder when window.lastContextStatus is null.)
 */
export async function emitContextStatus(
  prepared: PreparedAgentRequest,
  ctx: ServerContext,
  sessionId: string,
  emitSse: (ev: ServerEvent) => void,
): Promise<void> {
  try {
    const { getContextStatus, resolveAnthropicTransport, estimateTokens } = await import("../../../context-manager/index.js");
    // Size the reported window against the transport the turn will actually run
    // on — the Anthropic CLI/OAuth path serves a smaller effective window, so
    // the % the UI shows must reflect that or it reads far below reality. Add
    // the baseline the request carries outside the conversation (system prompt +
    // tools + the CLI subprocess's own wrapping) so the % isn't far short of the
    // real request. Uses the session's REAL observed baseline where one exists
    // (O(1) cache, Anthropic only, seeded from clean turns); the string
    // estimate otherwise — without it a local model's first reading showed
    // 0K of a 29k-token request. The meter then follows each round's real
    // prompt (chat-runner/event-pump.ts).
    const transport = resolveAnthropicTransport(prepared.authSource);
    let baselineTokens = 0;
    if (process.env.LAX_CONTEXT_BASELINE !== "0") {
      const { getSessionBaselineTokens, noteEstimatedOverhead } = await import("../../../canonical-loop/index.js");
      const estimated = estimateTokens(prepared.systemPrompt) + estimateTokens(JSON.stringify(prepared.tools));
      noteEstimatedOverhead(sessionId, prepared.provider, prepared.model, transport, estimated);
      baselineTokens = getSessionBaselineTokens(sessionId, prepared.model) ?? estimated;
    }
    const status = getContextStatus(prepared.cleanHistory, prepared.model, undefined, transport, baselineTokens);
    const ev = {
      type: "context_status" as const,
      percentage: status.percentage,
      level: status.level,
      usedTokens: status.usedTokens,
      maxTokens: status.maxTokens,
      compacted: false,
    };
    emitSse(ev);
    ctx.chatWs.emit(sessionId, ev);
  } catch { /* best-effort telemetry */ }
}

/** IDE sessions: strip the delegation tools (each row's `hiddenFrom.ide`) so
 *  an in-editor chat can't spawn or steer workers. */
export function filterToolsForSession(
  tools: PreparedAgentRequest["tools"],
  sessionId: string,
): PreparedAgentRequest["tools"] {
  return tools.filter(t => !hiddenForSession(t.name, sessionId));
}

/** Strip `>>discuss` prefix if present so the routing decision can act on raw intent. */
export async function applyDiscussPrefix(message: string): Promise<string> {
  const { hasDiscussPrefix, stripDiscussPrefix } = await import("../../../routing/index.js");
  return hasDiscussPrefix(message) ? stripDiscussPrefix(message) : message;
}
