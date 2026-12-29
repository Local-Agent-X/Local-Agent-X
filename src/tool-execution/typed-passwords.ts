/**
 * The passwords the owner typed in a chat, for a chat restricted after a leak
 * (carried-private.ts). No fact says that a word is a password, so there are
 * two answers. One the owner called a password ("my password is …", "pw: …") is
 * held to be one, whatever it looks like. Any other word that mixes letters,
 * digits and signs as no name does could be a password or a part number, and
 * the owner is told so on the card.
 *
 * What it misses: a plain word nobody called a password, and one introduced in
 * another language than the few here; the call still asks.
 */
import { join } from "node:path";
import { errandRootOf } from "../browser/session-owner-registry.js";
import { getLaxDir } from "../lax-data-dir.js";
import { readSessionLog } from "../memory/session-message-log.js";
import { decodedPayloadViews, isPlainValue, isStrongValue } from "../security/secrets/index.js";
import type { ToolCallContext } from "./context.js";
import { ownerTyped } from "./unnamed-delete-gate.js";

export interface TypedWords { passwords: string[]; unsure: string[] }

const CALLED_ONE = /\b(?:pass(?:word|code|phrase|wort|wd)|pwd?|pin|contraseña|mot de passe)\b(?:[^\n:=]{0,40}?(?:\s(?:is|ist|es|est)\s*:?|[:=]))?\s*["'`“]?([^\s"'`”]{4,})/giu;

const bare = (word: string): string => word.replace(/[.,;:!?)\]}>]+$/, "");
/** "my password is wrong" names none. */
const couldBeCalledOne = (word: string): boolean => /[^\p{L}]/u.test(word) || /\p{Ll}\p{Lu}/u.test(word) || isStrongValue(word);
const mixed = (word: string): boolean => word.length >= 8 && !/[/@\\]/.test(word) && isStrongValue(word) && !isPlainValue(word);

function wordsIn(text: string): TypedWords {
  const passwords = [...text.matchAll(CALLED_ONE)].map((match) => bare(match[1])).filter((word) => word.length >= 4 && couldBeCalledOne(word));
  const unsure = text.split(/[\s"'`,;]+/).map(bare).filter(mixed);
  return { passwords: [...new Set(passwords)], unsure: [...new Set(unsure)] };
}

/** What the owner typed here, or in the chat this works for. A call from the
 *  inbox, a worker and the MCP bridge bring no messages of the chat along, so
 *  its saved log is read as well. */
export function passwordsTyped(ctx: ToolCallContext, sessionId: string): TypedWords {
  const chat = errandRootOf(sessionId) ?? sessionId;
  const saved = readSessionLog(join(getLaxDir(), "sessions"), chat)?.messages ?? [];
  return wordsIn([ownerTyped(ctx), ownerTyped({ priorMessages: saved, callContext: "local", sessionId: chat })].join("\n"));
}

/** Does any of these words stand in what a call carries, encoded or not? */
export function carriedWords(texts: readonly string[], words: readonly string[]): boolean {
  return words.length > 0 && decodedPayloadViews(texts.join("\n")).some((view) => words.some((word) => view.includes(word)));
}
