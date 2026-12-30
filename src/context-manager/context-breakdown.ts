/**
 * What a chat's context is spent on. The one owner of the parts: the phone's
 * `breakdown` and the desktop's Overview (public/js/side-overview.js) are both
 * what {@link contextBreakdown} makes of a round's {@link ContextSpend}, over
 * GET /api/sessions/<id>/context. The meter said "20% used" and nothing said
 * what filled it (2026-12-11).
 *
 * The total is the provider's count of a round; it does not say what the tokens
 * went to. So each part is estimated from that round's own text, all by the
 * same counter (token-estimation.ts), and then ALL of them are scaled by one
 * factor to the count. Not the rest given to one part: the counter is off by
 * about the same factor on every kind of text, and that whole error would land
 * on one part, which goes negative when the counter reads high. The scaled
 * parts add up to the count exactly and none is below zero.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isHarnessRow } from "../harness-rows.js";
import type { PromptSpend } from "../prompt-telemetry.js";
import { estimateTokens, messageTokens } from "./token-estimation.js";

/** The parts, as a person knows them. Free space is none: whoever shows them
 *  works it out from the window. */
const PART_LABELS = {
  messages: "Messages",
  tool_results: "Tool results",
  system_prompt: "Instructions",
  tools: "Built-in tools",
  connected_tools: "Connected tools",
  memory: "Memory",
  skills: "Skills",
  summary: "Summary of older messages",
} as const satisfies Record<PromptSpend, string> & Record<string, string>;
export type ContextPartId = keyof typeof PART_LABELS;

const MESSAGE_LABELS = { user: "Your messages, and notes sent with them", replies: "Replies", tool_calls: "Tool calls" } as const;
export type MessageKind = keyof typeof MESSAGE_LABELS;

export interface Spent { tokens: number; count: number }

/** Estimated, unscaled tokens of one round. Counts only: no text of the chat. */
export interface ContextSpend {
  parts: Partial<Record<ContextPartId, number>>;
  messages: Partial<Record<MessageKind, Spent>>;
  resultsByTool?: Record<string, Spent>;
}

export interface ContextPart { id: string; label: string; tokens: number }
export interface ContextPartDetail extends ContextPart { count: number }

/** What a picture costs, about: Claude's own figure for one at its size limit,
 *  and the others' are of that order. The text counter does not see them. */
const IMAGE_TOKENS = 1_500;

type ToolCall = { id?: string; function?: { name?: string; arguments?: string } };

/** What the conversation the model is sent comes to, by kind. */
export function conversationSpend(view: readonly ChatCompletionMessageParam[]): ContextSpend & Required<Pick<ContextSpend, "resultsByTool">> {
  const messages: ContextSpend["messages"] = {};
  const byTool = new Map<string, Spent>();
  const toolNameById = new Map<string, string>();
  const add = (kind: MessageKind, tokens: number, count = 1) => {
    const sum = (messages[kind] ??= { tokens: 0, count: 0 });
    sum.tokens += tokens;
    sum.count += count;
  };
  for (const msg of view) {
    const { tool_calls: calls = [], tool_call_id: callId, images = [] } =
      msg as { tool_calls?: ToolCall[]; tool_call_id?: string; images?: readonly unknown[] };
    const tokens = messageTokens(msg) + images.length * IMAGE_TOKENS;
    if (msg.role === "tool") {
      const name = toolNameById.get(String(callId ?? "")) ?? "tool";
      const sum = byTool.get(name) ?? { tokens: 0, count: 0 };
      byTool.set(name, { tokens: sum.tokens + tokens, count: sum.count + 1 });
      continue;
    }
    if (msg.role !== "assistant") { add("user", tokens, isHarnessRow(msg) ? 0 : 1); continue; }
    for (const tc of calls) if (tc.id) toolNameById.set(tc.id, tc.function?.name || "tool");
    const inCalls = calls.reduce((n, tc) => n + estimateTokens(tc.function?.name || "") + estimateTokens(tc.function?.arguments || "") + 10, 0);
    if (calls.length) add("tool_calls", inCalls, calls.length);
    if (!calls.length || msg.content) add("replies", tokens - inCalls);
    else messages.tool_calls!.tokens += tokens - inCalls;
  }
  const total = (sums: Iterable<Spent>) => [...sums].reduce((n, s) => n + s.tokens, 0);
  return {
    parts: { messages: total(Object.values(messages)), tool_results: total(byTool.values()) },
    messages,
    resultsByTool: Object.fromEntries(byTool),
  };
}

/** The parts of `usedTokens`, largest first; none of 0. Empty when the round
 *  has no estimate to go by. */
export function contextBreakdown(spend: ContextSpend, usedTokens: number): ContextPart[] {
  const ids = Object.keys(PART_LABELS) as ContextPartId[];
  return shares(ids.map((id) => ({ id, label: PART_LABELS[id], weight: spend.parts[id] ?? 0 })), usedTokens);
}

/** The finer split of the two parts that are the conversation, each adding up
 *  to its part in `breakdown`. */
export function contextDetail(spend: ContextSpend, breakdown: readonly ContextPart[]): { messages: ContextPartDetail[]; tool_results: ContextPartDetail[] } {
  const of = (id: ContextPartId, rows: Array<{ id: string; label: string; sum: Spent | undefined }>): ContextPartDetail[] =>
    shares(
      rows.map(({ sum, ...row }) => ({ ...row, weight: sum?.tokens ?? 0, count: sum?.count ?? 0 })),
      breakdown.find((part) => part.id === id)?.tokens ?? 0,
    );
  return {
    messages: of("messages", (Object.keys(MESSAGE_LABELS) as MessageKind[]).map((id) => ({ id, label: MESSAGE_LABELS[id], sum: spend.messages[id] }))),
    tool_results: of("tool_results", Object.entries(spend.resultsByTool ?? {}).map(([name, sum]) => ({ id: name, label: name, sum }))),
  };
}

/** `total` shared out by weight in whole tokens: rounded down, and what that
 *  leaves goes one each to those that lost the most. */
function shares<T extends { weight: number }>(rows: readonly T[], total: number): Array<Omit<T, "weight"> & { tokens: number }> {
  const sum = rows.reduce((n, row) => n + row.weight, 0);
  if (!(sum > 0) || !(total > 0)) return [];
  const exact = rows.map((row) => (row.weight * total) / sum);
  const tokens = exact.map(Math.floor);
  const left = total - tokens.reduce((n, t) => n + t, 0);
  const byLoss = exact.map((e, i) => [e - tokens[i], i] as const).sort((a, b) => b[0] - a[0]);
  for (const [, i] of byLoss.slice(0, left)) tokens[i] += 1;
  return rows.map(({ weight: _weight, ...row }, i) => ({ ...row, tokens: tokens[i] }))
    .filter((row) => row.tokens > 0).sort((a, b) => b.tokens - a.tokens);
}
