/**
 * What a chat's context is spent on: the conversation the model is sent,
 * split by kind (earlier-chat summary, the owner's messages, replies, tool
 * calls, tool results) and its tool results by tool. The side panel's
 * Overview shows it when the Context row is opened (public/js/side-overview.js):
 * the meter said "20% used" and nothing said what filled it (2026-12-11).
 *
 * Estimates, by the same counter the meter's pure-estimate path uses
 * (token-estimation.ts). The instructions and tool list the request carries
 * outside the conversation are not here: the panel shows them as the rest of
 * the meter's measured total.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { estimateTokens, messageTokens } from "./token-estimation.js";
import { isCheckpointSummaryRow } from "./checkpoint-history.js";

export type ContextPartKey = "summary" | "user" | "replies" | "toolCalls" | "toolResults";

export interface ContextBreakdown {
  parts: Array<{ key: ContextPartKey; tokens: number; count: number }>;
  /** Tool results by tool, largest first. */
  tools: Array<{ name: string; tokens: number; calls: number }>;
}

function textOf(msg: ChatCompletionMessageParam): string {
  const c = (msg as { content?: unknown }).content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join("");
}

type ToolCall = { id?: string; function?: { name?: string; arguments?: string } };

/** Pure: the breakdown of `view`, the messages the model is sent. */
export function contextBreakdown(view: ChatCompletionMessageParam[]): ContextBreakdown {
  const sums: Record<ContextPartKey, { tokens: number; count: number }> = {
    summary: { tokens: 0, count: 0 }, user: { tokens: 0, count: 0 }, replies: { tokens: 0, count: 0 },
    toolCalls: { tokens: 0, count: 0 }, toolResults: { tokens: 0, count: 0 },
  };
  const add = (k: ContextPartKey, tokens: number, count = 1) => { sums[k].tokens += tokens; sums[k].count += count; };
  const toolNameById = new Map<string, string>();
  const tools = new Map<string, { tokens: number; calls: number }>();
  for (const msg of view) {
    const role = (msg as { role: string }).role;
    if (role === "assistant") {
      const calls = ((msg as { tool_calls?: ToolCall[] }).tool_calls) ?? [];
      const callTokens = calls.reduce((n, tc) => n + estimateTokens(tc.function?.name || "") + estimateTokens(tc.function?.arguments || "") + 10, 0);
      for (const tc of calls) if (tc.id) toolNameById.set(tc.id, tc.function?.name || "tool");
      if (calls.length) add("toolCalls", callTokens, calls.length);
      if (textOf(msg).trim() || !calls.length) add("replies", messageTokens(msg) - callTokens);
    } else if (role === "tool") {
      const tokens = messageTokens(msg);
      add("toolResults", tokens);
      const name = toolNameById.get(String((msg as { tool_call_id?: string }).tool_call_id ?? "")) ?? "tool";
      const t = tools.get(name) ?? { tokens: 0, calls: 0 };
      t.tokens += tokens; t.calls += 1;
      tools.set(name, t);
    } else if (isCheckpointSummaryRow(msg)) {
      add("summary", messageTokens(msg));
    } else {
      add("user", messageTokens(msg));
    }
  }
  return {
    parts: (Object.keys(sums) as ContextPartKey[]).map((key) => ({ key, ...sums[key] })),
    tools: [...tools.entries()].map(([name, t]) => ({ name, ...t })).sort((a, b) => b.tokens - a.tokens),
  };
}
