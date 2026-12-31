/**
 * The opening of a chat's next message, read by the model before the message
 * comes.
 *
 * Between two messages the conversation a chat replays changes in its middle:
 * the turn before the newest one has its tool results cleared
 * (context-manager/prune-tool-results.ts), which keeps the chat small. A
 * runtime that resumes only from the end of the last prompt (a hybrid model on
 * llama.cpp, adapters/openai-compat/local-wire.ts) then reads the whole prompt
 * again when the message arrives: 283k tokens, two minutes before the first
 * word, on 17 of 26 follow-ups of one chat on a 630k window (2026-12-31).
 *
 * What the next message will open with is known the moment a reply ends:
 * everything but the message. So it is sent then, for one token, and the
 * message that follows extends a prompt the runtime already holds. Measured
 * on the same model: 2.4 s of reading without it, 0.1 s with it, and no worse
 * than before when the read is cut off by the message itself.
 *
 * The request is built by the code that builds the real one: the history rows
 * an op is seeded with (seed-messages.ts), the conversation the turn loop
 * makes of them (turn-loop/build-input.ts), and the request of the adapter
 * that ran the chat's last turn. What the real first request adds that this
 * cannot know (a summary that lands with it, old screenshots leaving) makes
 * the read useless, never wrong: the model reads again, as it did before.
 * checkOpeningReadAhead says in the log which happened.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import type { CanonicalMessage } from "../contract-types.js";
import type { ProviderRequest } from "../../providers/adapter/types.js";
import type { ProviderId } from "../../providers/provider-ids.js";
import { createLogger } from "../../logger.js";
import { modelCallerInScope } from "../../local-runtimes/gpu-slots.js";
import { takeSlotForModel } from "../../local-runtimes/local-runtime-slots.js";
import { isLocalModelEndpoint } from "../../local-runtimes/model-endpoint.js";
import { markServingChat } from "../../local-runtimes/residency.js";
import { chatTransportFor } from "../adapters/openai-compat/chat-transport.js";
import { conversationRows } from "../turn-loop/build-input.js";
import { historySeedRows } from "./seed-messages.js";

const logger = createLogger("canonical-loop.opening-read");

/**
 * Which providers' chats are read ahead, and why the others are not. Every
 * provider is listed, so a new one is decided here before it builds.
 */
const READ_AHEAD: Record<ProviderId, true | string> = {
  // A model on this machine or the home network: the read costs GPU time
  // nobody was using. A model of these providers served from the cloud (an
  // Ollama Turbo model picked in the local list) is not, by its endpoint.
  local: true,
  custom: true,
  // A read here is a request billed for the whole changed prompt, spent on a
  // message that may never come. These caches also resume from the longest
  // prefix they hold, so what a message re-reads is what follows the change,
  // not the whole prompt.
  "ollama-cloud": "billed per request",
  openai: "billed per request",
  xai: "billed per request",
  gemini: "billed per request",
  codex: "counted against the plan's use",
  // Its cache is kept warm by its own pings (anthropic-client/cache-keep-alive.ts),
  // which re-send the prefix it already wrote; a new prefix is a cache write.
  anthropic: "a cache write, counted against the plan's use",
  "anthropic-api": "a cache write, billed",
};

/** Whether a chat on `provider`, served at `baseURL`, is read ahead. */
export function readsOpeningAhead(provider: string, baseURL: string | undefined): boolean {
  return READ_AHEAD[provider as ProviderId] === true && isLocalModelEndpoint(baseURL);
}

/** Why a provider's chats are not read ahead, or null when they are. */
export function openingNotReadAheadBecause(provider: ProviderId): string | null {
  const why = READ_AHEAD[provider];
  return why === true ? null : why;
}

/** What builds a chat's opening request: the adapter its last turn ran on. */
export interface OpeningBuilder {
  openingRequest(messages: CanonicalMessage[], signal: AbortSignal): ProviderRequest | null;
}

const MAX_CHATS = 64;
const builders = new Map<string, OpeningBuilder>();

/** What was read ahead for a chat, to compare its next first request with. */
interface Read { model: string; system: string; tools: string; rows: string[] }
const reads = new Map<string, Read>();

function keepLatest<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CHATS) map.delete(map.keys().next().value as string);
}

/** A chat's turn runs on `builder`: its next opening is built by it. */
export function keepOpeningBuilder(sessionId: string, builder: OpeningBuilder): void {
  if (sessionId) keepLatest(builders, sessionId, builder);
}

export function hasOpeningBuilder(sessionId: string): boolean {
  return builders.has(sessionId);
}

export interface OpeningRead { model: string; promptTokens: number | null; cachedTokens: number | null; ms: number }

const rowsOf = (messages: readonly ChatCompletionMessageParam[]): string[] => messages.map((m) => JSON.stringify(m));

/**
 * Send the opening of `sessionId`'s next message for one token. `cleanHistory`
 * is the conversation that message will replay
 * (agent-request/prepare-request/turn-history.ts). Null when the chat has no
 * builder, or the GPU was not free before `signal` gave the read up.
 */
export async function readOpeningAhead(
  sessionId: string, cleanHistory: Parameters<typeof historySeedRows>[1], signal: AbortSignal,
): Promise<OpeningRead | null> {
  const builder = builders.get(sessionId);
  if (!builder) return null;
  const req = builder.openingRequest(conversationRows(historySeedRows(`ahead-${sessionId}`, cleanHistory)), signal);
  if (!req?.baseURL) return null;
  const release = await takeSlotForModel({ baseUrl: req.baseURL, model: req.model, signal });
  if (!release) return null;
  // To everything else on this model the read is the chat: side work waits
  // for it and for the quiet after it (local-runtimes/conversation-quiet.ts).
  const endServing = markServingChat(req.model);
  const started = Date.now();
  try {
    let promptTokens: number | null = null;
    let cachedTokens: number | null = null;
    for await (const chunk of (await chatTransportFor(req.baseURL)).stream(req)) {
      if (chunk.type === "error") throw new Error(chunk.message);
      if (chunk.type === "usage") { promptTokens = chunk.promptTokens; cachedTokens = chunk.cachedTokens ?? null; }
    }
    keepLatest(reads, sessionId, { model: req.model, system: req.systemPrompt, tools: JSON.stringify(req.tools), rows: rowsOf(req.messages) });
    return { model: req.model, promptTokens, cachedTokens, ms: Date.now() - started };
  } finally {
    endServing();
    release();
  }
}

/**
 * A chat's turn is sending its first request: say whether it extends what was
 * read ahead for it. Facts for the log; the request goes out either way.
 * Returns what differed, "" when nothing did, null when nothing was read ahead.
 */
export function checkOpeningReadAhead(sessionId: string | undefined, req: Pick<ProviderRequest, "model" | "systemPrompt" | "tools" | "messages">): string | null {
  // A worker carries its chat's id; only the chat's own turn is what was read ahead.
  if (!sessionId || modelCallerInScope() !== "chat") return null;
  const read = reads.get(sessionId);
  if (!read) return null;
  reads.delete(sessionId);
  const moved = whatMoved(read, req);
  if (moved) logger.warn(`${req.model}: the opening read ahead for ${sessionId.slice(0, 16)} is not what its message sent: ${moved}; the prompt is read again`);
  else logger.info(`${req.model}: the message in ${sessionId.slice(0, 16)} extends the ${read.rows.length} rows read ahead`);
  return moved ?? "";
}

function whatMoved(read: Read, req: Pick<ProviderRequest, "model" | "systemPrompt" | "tools" | "messages">): string | null {
  if (read.model !== req.model) return `the model is ${req.model}, not ${read.model}`;
  if (read.system !== req.systemPrompt) return "the system text changed";
  if (read.tools !== JSON.stringify(req.tools)) return "the tool list changed";
  const rows = rowsOf(req.messages);
  const at = read.rows.findIndex((row, i) => rows[i] !== row);
  if (at < 0) return null;
  // The message joins a user row the history ended on (build-input.ts
  // collapseAdjacentUserMessages): the row grew at its end, as a new row would.
  if (at === read.rows.length - 1 && req.messages[at]?.role === "user") return null;
  return `row ${at + 1} of ${read.rows.length} differs (${req.messages[at]?.role ?? "missing"})`;
}

/** Test seam. */
export function _resetOpeningReadsForTests(): void {
  builders.clear();
  reads.clear();
}
