/**
 * How much transcript the compaction summarizer reads, how much it may write,
 * and how long it gets.
 *
 * The summarizer is the user's own chat provider and model (classifyWithLLM,
 * role "review"), which need not be the model a chat with one of its own runs
 * on. So what it reads follows its own window, up to a quarter of it (capped),
 * with the per-row clips and the timeout scaled alike; what it may write also
 * stays in proportion to the chat's window, where the summary has to fit.
 *
 * LOCAL_SUMMARY_BUDGET is the least any summarizer gets, and all one gets whose
 * window is not known: a custom endpoint, or a local model whose runtime does not
 * say what it would run the call at. A one-shot call to a small local model runs at DISPATCH_NUM_CTX
 * (16,384 tokens), and an over-long prompt is refused, or cut from the FRONT
 * with the instructions first (2026-09-14): hence 30,000 characters.
 */
import { resolveProviderContext, type ProviderContext } from "../providers/resolve-provider-context.js";
import { effectiveContextWindow } from "./effective-window.js";
import { localModelSizeBytes } from "../llm-dispatch/ollama.js";
import { getRuntimeForModel, probeFor } from "../local-runtimes/index.js";
import { dispatchNumCtx } from "../local-runtimes/residency.js";

export interface SummaryBudget {
  transcriptChars: number;
  /** Per-row clip by kind: user rows carry the constraints, so they keep most. */
  rowChars: { user: number; assistant: number; tool: number };
  replyChars: number;
  timeoutMs: number;
}

export const LOCAL_SUMMARY_BUDGET: SummaryBudget = {
  transcriptChars: 30_000,
  rowChars: { user: 2000, assistant: 800, tool: 400 },
  replyChars: 6000,
  timeoutMs: 30_000,
};

const WINDOW_SHARE = 0.25;
const MAX_TRANSCRIPT_TOKENS = 120_000;
/** A model on this machine reads at the machine's speed. Its time grows in step
 *  with its transcript, so one that keeps up with the least budget keeps up with
 *  this one, and MAX_TIMEOUT_MS is reached at four times that budget. */
const MAX_LOCAL_TRANSCRIPT_TOKENS = 40_000;
/** Dense text (code, snapshots) runs near 3 characters a token. */
const CHARS_PER_TOKEN = 3;
const MAX_ROW_SCALE = 8;
const MAX_REPLY_CHARS = 24_000;
const MAX_TIMEOUT_MS = 120_000;

function transcriptCharsFor(windowTokens: number, maxTokens = MAX_TRANSCRIPT_TOKENS): number {
  const tokens = Math.min(windowTokens * WINDOW_SHARE, maxTokens);
  return Math.max(LOCAL_SUMMARY_BUDGET.transcriptChars, Math.floor(tokens * CHARS_PER_TOKEN));
}

const replyCharsFor = (transcriptChars: number): number =>
  Math.min(Math.floor((LOCAL_SUMMARY_BUDGET.replyChars * transcriptChars) / LOCAL_SUMMARY_BUDGET.transcriptChars), MAX_REPLY_CHARS);

/** The longest summary a chat whose model has `windowTokens` is given. */
export const summaryReplyChars = (windowTokens: number): number => replyCharsFor(transcriptCharsFor(windowTokens));

/** The budget for a summarizer on `provider` whose own window is `windowTokens`. */
export function summaryBudgetFor(provider: string | undefined, windowTokens: number | undefined): SummaryBudget {
  if (!provider || provider === "custom" || !windowTokens || windowTokens <= 0) return LOCAL_SUMMARY_BUDGET;
  const base = LOCAL_SUMMARY_BUDGET;
  const local = provider === "local";
  const transcriptChars = transcriptCharsFor(windowTokens, local ? MAX_LOCAL_TRANSCRIPT_TOKENS : MAX_TRANSCRIPT_TOKENS);
  const scale = transcriptChars / base.transcriptChars;
  const rows = Math.min(scale, MAX_ROW_SCALE);
  const timeoutMs = local ? Math.floor(base.timeoutMs * scale) : base.timeoutMs + Math.floor(transcriptChars / 10_000) * 3_000;
  return {
    transcriptChars,
    rowChars: { user: Math.floor(base.rowChars.user * rows), assistant: Math.floor(base.rowChars.assistant * rows), tool: Math.floor(base.rowChars.tool * rows) },
    replyChars: replyCharsFor(transcriptChars),
    timeoutMs: Math.min(timeoutMs, MAX_TIMEOUT_MS),
  };
}

/**
 * The window a one-shot call to local `model` runs at, asked of what decides it
 * and asked now. The window on record (model-windows.ts) is what chat is sized
 * by and can be larger: it keeps what the last sweep saw loaded, and a small
 * model since unloaded runs a one-shot call at DISPATCH_NUM_CTX.
 *
 * Ollama runs the call at the num_ctx it carries, which dispatchNumCtx picks
 * (llm-dispatch/ollama.ts); none carried is the runtime's own default, which
 * nothing states. Other runtimes take no size: the call gets what the model is
 * loaded at, and one not loaded yet reports nothing.
 */
async function localCallWindow(model: string): Promise<number | undefined> {
  const runtime = getRuntimeForModel(model);
  if (!runtime) return undefined;
  try {
    if (runtime.kind === "ollama") {
      return await dispatchNumCtx(runtime.endpoint.baseUrl, model, localModelSizeBytes(model), undefined, "manual");
    }
    return (await probeFor(runtime.kind)?.probeModel(runtime.endpoint, model))?.contextWindow ?? undefined;
  } catch {
    return undefined;
  }
}

/** The summarizer's own window, or undefined when it is not known. */
async function summarizerWindow({ provider, model }: ProviderContext, chatWindowTokens: number | undefined): Promise<number | undefined> {
  // No model is set, so the provider's default answers: the chat's window is
  // the nearest thing known.
  if (!model) return provider === "local" ? undefined : chatWindowTokens;
  if (provider === "local") return localCallWindow(model);
  // "anthropic" is the subscription, which serves less than some models' nominal window.
  return effectiveContextWindow(model, provider === "anthropic" ? "cli" : undefined);
}

/** The budget for the user's current chat provider (the summarizer's own),
 *  writing for a chat whose model has `chatWindowTokens`, when that is known. */
export async function currentSummaryBudget(chatWindowTokens: number | undefined): Promise<SummaryBudget> {
  const ctx = await resolveProviderContext().catch(() => null);
  const budget = ctx ? summaryBudgetFor(ctx.provider, await summarizerWindow(ctx, chatWindowTokens)) : LOCAL_SUMMARY_BUDGET;
  if (!chatWindowTokens) return budget;
  return { ...budget, replyChars: Math.min(budget.replyChars, summaryReplyChars(chatWindowTokens)) };
}
