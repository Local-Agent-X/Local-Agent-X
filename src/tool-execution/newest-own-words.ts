/**
 * What the owner wrote themselves in the newest message, for a gate that reads it
 * as their yes (chat-consent.ts). A gate that looks for a name asks ownerNaming (unnamed-delete-gate.ts);
 * both go by the record on the row, and a row without one counts whole.
 */
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { isHarnessRow } from "../harness-rows.js";
import { otherOpensTurn, rowWords } from "./unnamed-delete-gate.js";

/** Null when that message is the words of a button they pressed. */
export function newestOwnWords(rows: readonly ChatCompletionMessageParam[] = []): string | null {
  for (let i = rows.length - 1; i >= 0; i--) {
    const words = rowWords(rows[i]);
    if (!words) continue;
    if ((words.from === "other" || !words.recorded) && otherOpensTurn({ priorMessages: rows }, rows.findLast((m) => m.role === "user" && !isHarnessRow(m)))) return "";
    return words.from === "button" ? null : words.own.join("\n");
  }
  return "";
}
