/**
 * A summary of older messages written without a model: the start of each
 * message, and any earlier summary whole. What a compact by hand stands on when
 * the model that writes the real one (compaction.ts) does not answer.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { markedMessage, senderOf } from "../memory/message-sender.js";
import { cutOpeningRow, DEFAULT_CARRY_CHARS, earlierSummaryText, isNothingNotable, splitOpeningBriefs } from "./opening-rows.js";

const oneLine = (words: string): string => words.slice(0, 200).replace(/\n/g, " ");

export function transcriptDigest(messages: ChatCompletionMessageParam[]): string {
  const { briefs, rest } = splitOpeningBriefs(messages);
  const lines: string[] = [];
  for (const m of rest) {
    if (typeof m.content !== "string") continue;
    if (m.role === "system") {
      const said = earlierSummaryText(m.content);
      if (!isNothingNotable(said)) lines.push(said);
    } else if (m.role === "user") {
      const sender = senderOf(m, m.content);
      lines.push(sender ? markedMessage(m.content, sender, oneLine) : `[User] ${oneLine(m.content)}`);
    } else if (m.role === "assistant") {
      lines.push(`[Agent] ${m.content.split("\n").filter((l) => l.trim()).slice(0, 2).join(" ").slice(0, 200)}`);
    }
  }
  const carried = briefs.map((m) => cutOpeningRow(String(m.content), Math.floor(DEFAULT_CARRY_CHARS / briefs.length)));
  return [...carried, lines.join("\n")].filter(Boolean).join("\n\n");
}
