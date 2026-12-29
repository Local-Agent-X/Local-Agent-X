/**
 * The words of the user's that are kept with a fact (`facts.user_quote`): a quote of the
 * save found in what they typed or said that turn, and nothing else. One that was not
 * found, or found only in an earlier row, is not kept.
 *
 * Decided for the whole call at once, where its verdicts are recorded. When the message
 * the quote was found in, or any text of the call, names a credential or holds what a
 * mask or a secret check knows, none of its quotes is kept: which of the words is the
 * secret cannot be told by its look ("the password is 4821"). The facts are saved all the
 * same. A secret nobody named in that message is kept, as it is in a fact's own text.
 *
 * A quote that reads as an injected instruction is not kept either (write-safely.ts).
 * Any other is kept as given but for the marks the model put round it, on one line and cut; whoever shows it makes it safe to show
 * (fact-provenance-label.ts quotesWithin).
 */
import { mentionsCredential } from "../data-lineage/secret-values.js";
import { holdsSecretShape } from "../net/egress-user-channel.js";
import { checkMemoryTaint } from "../sanitize.js";
import type { KeptQuote, OwnerQuote } from "./owner-quote.js";
import { clippedText } from "./text-utils.js";
import { maskedQuote, normalizedForMemory } from "./write-safely.js";

const STORED_QUOTE_MAX = 300;

const onOneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

function touchesSecret(given: string): boolean {
  const text = normalizedForMemory(given);
  return mentionsCredential(text) || holdsSecretShape(text) || maskedQuote(text) !== text;
}

/**
 * The quotes of one call to keep, each with the fact it was given for. `saved` is all
 * the call says beside its quotes, `message` the pieces the user typed of the message
 * they were looked for in, `heard`: that message was spoken,
 * `wordsOf`: the part of a quote that is in it (owner-quote.ts quotedWords).
 */
export function quotesToKeep(quotes: readonly OwnerQuote[], call: { saved: string; message: readonly string[]; heard: boolean; wordsOf?: (quote: string) => string | undefined }): KeptQuote[] {
  const found = quotes.filter((q) => q.found === "turn");
  if (found.length === 0) return [];
  const texts = [call.saved, ...call.message, ...quotes.map((q) => q.quote)];
  // Its lines joined as well: a key broken over two is whole only then.
  if (texts.some((text) => touchesSecret(text) || (text.includes("\n") && touchesSecret(text.split("\n").map((line) => line.trim()).join(""))))) return [];
  return found.flatMap(({ fact, quote }) => {
    const text = onOneLine(call.wordsOf?.(quote) ?? quote);
    return checkMemoryTaint(quote).safe && checkMemoryTaint(text).safe
      ? [{ fact, text: clippedText(text, STORED_QUOTE_MAX), heard: call.heard }] : [];
  });
}
