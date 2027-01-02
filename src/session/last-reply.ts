/**
 * What a chat's last reply left the user with: when it came, and whether it ended
 * on a question of the agent's they have not answered. Read from the chat's own
 * rows each time it is saved and kept in its list row (memory/session-metadata-cache.ts),
 * so a list can mark the chat without opening it. A question is one put through a
 * tool whose row asks (`asksUser`, tool-policies.types.ts), never the wording of a reply.
 */
import type { ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions.js";
import { isAppWritten, isHarnessRow } from "../harness-rows.js";
import { messageProvenance } from "../memory/session-message-provenance.js";
import { askedQuestionOf, type AskedQuestion } from "../tool-registry.js";

/** The questions an assistant row's tool calls put to the user. */
export function questionsAsked(calls: readonly ChatCompletionMessageToolCall[]): AskedQuestion[] {
  return calls.flatMap((call) => {
    if (call.type !== "function") return [];
    let args: unknown;
    try { args = JSON.parse(call.function.arguments); } catch { return []; } // no readable question in it
    const asked = args && typeof args === "object" ? askedQuestionOf(call.function.name, args as Record<string, unknown>) : undefined;
    return asked ? [asked] : [];
  });
}

/** Does the chat end on a question put to the user? A delivered one ends the turn, so
 *  words of the agent's own after the call mean it was refused and the turn went on. */
function endsOnQuestion(rows: readonly ChatCompletionMessageParam[]): boolean {
  const after: string[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (isHarnessRow(row)) continue;
    if (row.role === "user") return false;
    if (row.role !== "assistant" || isAppWritten(row)) continue;
    if (row.tool_calls?.length) {
      const asked = questionsAsked(row.tool_calls);
      return asked.length > 0 && after.every((text) => asked.some((question) => text.includes(question.text)));
    }
    if (typeof row.content === "string" && row.content.trim()) after.push(row.content);
  }
  return false;
}

export interface LastReply {
  /** When the last row the user was answered with was said, in ms. Absent when there is none or its time is not known. */
  repliedAt?: number;
  /** It ended on a question the user has not answered. */
  asksUser?: true;
}

export function lastReplyOf(rows: readonly ChatCompletionMessageParam[]): LastReply {
  const last = rows.findLast((row) => row.role === "assistant" && !isHarnessRow(row));
  const said = last && messageProvenance(last);
  const at = said?.createdAt && !said.timeUnknown ? Date.parse(said.createdAt) : NaN;
  return { ...(Number.isFinite(at) ? { repliedAt: at } : {}), ...(endsOnQuestion(rows) ? { asksUser: true as const } : {}) };
}
