/**
 * The model's own reasoning, kept on its assistant row and sent back to it on
 * the next step of the same tool loop.
 *
 * A hosted provider hands its reasoning back as an opaque payload only it can
 * read: Codex and Grok 5 encrypted reasoning items, Anthropic signed thinking blocks,
 * Gemini a thought signature. Sent back, the model continues from what it
 * already worked out; dropped, it starts each tool step from the visible text
 * alone. Chat Completions takes nothing back (every Grok before 5), and local models
 * replay plain text through their profile (`replayReasoning`), so neither
 * stores a payload here.
 *
 * Kept on `content.reasoningPayload` beside the readable `content.reasoning`
 * text: the two are different things (one is shown, one is a provider token),
 * and only the payload is provider-bound. Session history never carries it
 * (chat-runner/message-convert.ts copies an assistant row's text and tool
 * calls only), so a chat that switches provider cannot send one provider's
 * payload to another; `replayableReasoning` checks the origin regardless.
 */
import type { CanonicalMessage } from "../contract-types.js";
import { isMidLoopRow } from "../../harness-rows.js";

export type ReasoningProvider = "anthropic" | "codex" | "gemini" | "xai";

export interface ReasoningPayload {
  provider: ReasoningProvider;
  model: string;
  /** The provider's own reasoning objects, exactly as it returned them; null
   *  when `dropped`. */
  data: unknown;
  /** The step reasoned but its payload was over the cap and not kept. */
  dropped?: true;
}

/**
 * A payload larger than this is not kept on the row. A sanity bound on what
 * one step writes to disk, not a cost lever: it was 64 KB until 2026-11-15,
 * and that dropped exactly the steps where Opus drafted a whole file in its
 * thinking (26k output tokens, ~100 KB with signatures) while keeping the
 * smaller steps that built on those drafts. Opus got back "now I'll apply the
 * rewrite I worked out" without the rewrite, re-drafted it, and never wrote
 * the file: 0/4 on the ice-game scenario, 2/2 with replay off.
 */
export const MAX_REASONING_PAYLOAD_BYTES = 1024 * 1024;

/** The payload to store on an assistant row: undefined when there is nothing
 *  to keep, a `dropped` marker when it is over the cap. */
export function reasoningPayload(provider: ReasoningProvider, model: string, data: unknown): ReasoningPayload | undefined {
  if (data === undefined || data === null || (Array.isArray(data) && data.length === 0)) return undefined;
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_REASONING_PAYLOAD_BYTES) return { provider, model, data: null, dropped: true };
  return { provider, model, data };
}

/**
 * The assistant rows whose reasoning goes back to the model, by messageId:
 * rows of the current tool loop (toolLoopStart) whose payload came from this
 * provider and this model. Earlier turns'
 * reasoning is not replayed: providers ignore or strip it, and it would be
 * paid for on every step.
 *
 * All or nothing: when any step of the loop has a `dropped` payload, none of
 * the loop's reasoning goes back. A later step's reasoning builds on the
 * earlier ones, and getting it back without what it builds on is worse than
 * getting none (see MAX_REASONING_PAYLOAD_BYTES).
 *
 * `LAX_REASONING_REPLAY=0` turns replay off for every provider: an off switch
 * that needs no release, and the control for measuring what replay does to a
 * run (2026-11-15: Opus re-drafting a whole file in its thinking every step).
 */
export function replayableReasoning(
  messages: readonly CanonicalMessage[],
  provider: ReasoningProvider,
  model: string,
): Map<string, unknown> {
  const out = new Map<string, unknown>();
  if (process.env.LAX_REASONING_REPLAY === "0") return out;
  for (let i = toolLoopStart(messages); i < messages.length; i++) {
    const m = messages[i];
    if (m.role !== "assistant") continue;
    const p = payloadOf(m);
    if (!p || p.provider !== provider || p.model !== model) continue;
    if (p.dropped) return new Map();
    out.set(m.messageId, p.data);
  }
  return out;
}

/**
 * Where the current tool loop starts: after the last row the user wrote. A row
 * the harness wrote mid-loop (a nudge, the situational digest) is not the user
 * starting a new request, so the loop's reasoning runs on across it. Counted
 * as a loop start, every nudge threw away the reasoning of the steps before it
 * and changed those rows, so the prompt cache missed from there on
 * (2026-12-19, a gpt-6.2-sol trace: the row replayed at step 26 went out bare
 * at step 27, after "The user has not heard from you").
 */
export function toolLoopStart(messages: readonly CanonicalMessage[]): number {
  let start = 0;
  messages.forEach((m, i) => { if (m.role === "user" && !isMidLoopRow(m.content)) start = i + 1; });
  return start;
}

function payloadOf(m: CanonicalMessage): ReasoningPayload | null {
  const c = m.content as { reasoningPayload?: unknown } | null | undefined;
  const p = c && typeof c === "object" ? c.reasoningPayload : undefined;
  if (!p || typeof p !== "object") return null;
  const { provider, model, data, dropped } = p as Partial<ReasoningPayload>;
  if (typeof provider !== "string" || typeof model !== "string") return null;
  if (dropped === true) return { provider: provider as ReasoningProvider, model, data: null, dropped: true };
  return data !== undefined && data !== null ? { provider: provider as ReasoningProvider, model, data } : null;
}
