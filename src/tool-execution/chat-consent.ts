/**
 * Consent the user already gave in the chat, for the irreversible floor
 * (approval-decision.ts). The agent asks "delete the stale branch
 * agent/field-agent-1-mvohb7r0?", the user answers "Approved to remove it",
 * and a card asking the same question again only waits for someone to come
 * back to the desktop: it timed out, and the delete never ran (2026-10-26).
 *
 * The rule is narrow on purpose. The user's latest message is a plain yes with
 * no hedge in it, the command is ONE command (no chain to slip a second act
 * past the yes), the agent's message the user answered ends by asking about
 * that exact command (asksToRun), and every target it acts on (the words that
 * are not the program, its git subcommand or a flag) was named there or in the
 * user's own. A yes to a question that only mentioned the target ("agent/foo
 * is stale. Shall I run the tests?") is not consent to delete it.
 */
import type { ChatCompletionMessageParam, ChatCompletionMessageToolCall } from "openai/resources/chat/completions.js";
import { newestOwnWords } from "./newest-own-words.js";
import { currentHumanText } from "./unnamed-delete-gate.js";
import { splitShellSegments, tokenizeCommand } from "../security/layer/shell-lex.js";
import { isAppWritten, isHarnessRow } from "../harness-rows.js";
import { askedQuestionOf, closesTurn, type AskedQuestion } from "../tool-registry.js";

/** What was said around this call: the user's latest message and the
 *  agent's words it answered, absent when the rows do not say which those
 *  are. `onCard`: they are a question only a tool's own box showed (wrap_up),
 *  in no text of the agent's. `typed`: what the user wrote themselves of `user`,
 *  where that is not all of it. */
export interface ChatTurn {
  user: string;
  typed?: string;
  assistant?: string;
  onCard?: true;
}

const YES =
  /^\s*(?:yes|yep|yeah|sure|ok(?:ay)?|go ahead|do it|approved?|confirm(?:ed)?|proceed|go for it)\b|\b(?:approved? to|go ahead and)\s+\w+|^\s*(?:delete|remove|drop|force[- ]delete)\s+(?:it|them|that|those)\b/i;
const HEDGE = /\b(?:no|not|don'?t|do not|wait|stop|hold on|cancel|never|instead)\b|\?/i;

/** A negative contraction: any word ending in n't, with whichever character
 *  stands in for the apostrophe (phones and word processors type U+2019), and
 *  the common ones typed without it. */
const NEGATED = /n['’‘‛′ʼ＇`´]t\b|\b(?:dont|cant|wont|shouldnt|doesnt|isnt|didnt|cannot)\b/i;

/** A word that makes the yes conditional or partial: "ok but only if tests pass". */
const CONDITION =
  /\b(?:but|unless|until|except|only|if|after|before|first|once|when|though|although|however|maybe|perhaps|later|rather|skip|leave|keep|without)\b/i;

/** A letter the English lists above cannot judge: any outside a-z, or an a-z
 *  letter with a combining mark. "yes, но не удаляй" is not a yes read in full.
 *  A target's own name is no exception: the model writes the command, so it
 *  could make the refusal's words its targets. */
const UNJUDGED_LETTER = /[^\P{L}a-zA-Z]|[a-zA-Z]\p{M}/u;

/** The questions an assistant row's tool calls put to the user. */
function questionsAsked(calls: readonly ChatCompletionMessageToolCall[]): AskedQuestion[] {
  return calls.flatMap((call) => {
    if (call.type !== "function") return [];
    let args: unknown;
    try { args = JSON.parse(call.function.arguments); } catch { return []; } // no readable question in it
    const asked = args && typeof args === "object" ? askedQuestionOf(call.function.name, args as Record<string, unknown>) : undefined;
    return asked ? [asked] : [];
  });
}

/**
 * The words the turn before row `end` closed on, or null when its rows do not
 * say. Only that turn is read: it starts at the message before, whoever sent
 * it. A question put through a tool is the one the turn ended on. Otherwise it
 * is the one text after the turn's last call. A row the app added once the turn
 * was over (a finished worker's report, harness-rows.ts isAppWritten) is not
 * the agent's words, alone or joined to them (providers/sanitize.ts), and the
 * yes may answer it: nothing said before it counts either. A second text there,
 * or any after a call that closes the turn, may be such a row saved before they
 * were marked.
 */
function turnClosedOn(rows: readonly ChatCompletionMessageParam[], end: number): { text: string; onCard?: true } | null {
  const texts: string[] = [];
  let calls: readonly ChatCompletionMessageToolCall[] = [];
  let besideCalls = "";
  for (let j = end - 1; j >= 0 && calls.length === 0; j--) {
    const m = rows[j];
    if (isHarnessRow(m)) continue;
    if (m.role === "user") break;
    if (m.role !== "assistant") continue;
    if (isAppWritten(m)) return null;
    if (m.tool_calls?.length) {
      calls = m.tool_calls;
      if (typeof m.content === "string") besideCalls = m.content;
    } else if (typeof m.content === "string" && m.content.trim()) texts.push(m.content);
  }
  if (texts.length > 1) return null;
  const asked = questionsAsked(calls);
  if (asked.length > 0) {
    const [question] = asked;
    if (asked.length > 1 || (texts.length > 0 && texts[0].trim() !== question.text)) return null;
    const inText = !question.drawnByClient && (texts.length > 0 || besideCalls.includes(question.text));
    return inText ? { text: question.text } : { text: question.text, onCard: true };
  }
  if (texts.length === 0 || calls.some((call) => call.type === "function" && closesTurn(call.function.name))) return null;
  return { text: texts[0] };
}

/** The user's latest message and the agent's words it answered. A button's words are
 *  the answer the user pressed. */
export function chatTurnOf(priorMessages: readonly ChatCompletionMessageParam[] | undefined): ChatTurn {
  const turn = exchangeOf(priorMessages);
  const typed = newestOwnWords(priorMessages);
  return typed === null || typed.trim() === turn.user.trim() ? turn : { ...turn, typed };
}

function exchangeOf(priorMessages: readonly ChatCompletionMessageParam[] | undefined): ChatTurn {
  const user = currentHumanText(priorMessages);
  if (!user || !priorMessages) return { user };
  let i = priorMessages.length - 1;
  while (i >= 0 && !(priorMessages[i].role === "user" && priorMessages[i].content === user)) i--;
  const closed = turnClosedOn(priorMessages, i);
  if (!closed) return { user };
  return closed.onCard ? { user, assistant: closed.text, onCard: true } : { user, assistant: closed.text };
}

/** The words a command acts on: not the program, its git subcommand, or a flag. */
function targetsOf(command: string): string[] | null {
  const parts = splitShellSegments(command).map((s) => s.trim()).filter(Boolean);
  if (parts.length !== 1) return null;
  const words = tokenizeCommand(parts[0]).filter((w) => !/^\w+=/.test(w));
  const program = (words.shift() ?? "").toLowerCase();
  const sub = program === "git" ? words.findIndex((w) => !w.startsWith("-")) : -1;
  if (sub >= 0) words.splice(sub, 1);
  return words.filter((w) => !w.startsWith("-"));
}

/** `target` appears as a whole path-like word: "dist" is not named by "distribution". */
function namedAsWord(text: string, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w./~-])${escaped}(?:$|[^\\w./~-])`, "i").test(text);
}

/** The two forms of code every reader of the message pairs alike, the chat page
 *  (public/js/shared-md.js) included: a fence of three backticks, each on a line
 *  of its own, and a span between two single ones. Neither holds a backtick. */
const FENCE = /^[ \t]*```[^`\n]*\n(?:[^`]*\n)?[ \t]*```[ \t]*$/gm;
const SPAN = /(?<!`)`([^`]+)`(?!`)/g;
/** What stands in for a fence once it is read. The page marks what it has drawn
 *  with the same character, so a message that holds one gets the card. */
const FENCED = "\0";

/** What may follow the command in the question that asks for it. */
const QUESTION_END = /^\s*[?？؟][\s*_"'”’]*$/;

/** Where the shell reads whitespace. A no-break space is part of a word, and
 *  so is a carriage return that ends no line. */
const isBlank = (char: string) => char === " " || char === "\t" || char === "\n";

/** The one text a command has: whitespace runs count as one space, except in
 *  a command with a quote or a backslash, where they can be part of a name. */
function commandText(text: string): string {
  const lines = text.replace(/\r\n/g, "\n");
  let from = 0;
  let to = lines.length;
  while (from < to && isBlank(lines[from])) from++;
  while (to > from && isBlank(lines[to - 1])) to--;
  const trimmed = lines.slice(from, to);
  return /["'\\]/.test(trimmed) ? trimmed : trimmed.replace(/[ \t\n]+/g, " ");
}

/** Letters of any script, digits, a space, and the ASCII marks the page never
 *  takes for formatting. A backtick, `*` and `|` are left out because it does,
 *  `)` because it can close a link opened in the prose before the command and
 *  take the command into the link's address. */
const PLAIN = /^[\p{L}\p{M}\p{N} !"#$%&'(+,\-./:;<=>?@[\\\]^_{}~]+$/u;

/** Plain characters that still do not show as they are: letters and marks that
 *  draw nothing, two spaces drawn as one, the closing half of display maths
 *  (which can open in the prose), struck-out text, a picture's address, and a
 *  file drawn as a link by its name alone. */
const NOT_AS_WRITTEN =
  /\p{Default_Ignorable_Code_Point}| {2}|\\\]|\$\$|~~|https?:\/\/.*\.(?:png|jpe?g|gif|webp|svg)|workspace[\\/].*\.\w|^(?:[a-z]:)?[\\/]/iu;

/**
 * The page is sure to show `command` as it is, whatever the prose before it
 * opened. Everything the page draws differently ends with a mark of its own,
 * and none of those is in the command or may follow it (QUESTION_END), so
 * links, tables and maths elsewhere in the message are no reason for a card.
 */
const shownAsWritten = (command: string) => PLAIN.test(command) && !NOT_AS_WRITTEN.test(command);

/**
 * `message` ends by asking about exactly `command`: it is the whole of the last
 * code span, and only the question mark follows. Code marks say where a command
 * begins and ends; in plain words "ssh box rm -rf build" reads as holding
 * "rm -rf build". A command written earlier may be one the agent says it will
 * not run, ahead of a question about something else. Other code in the same
 * paragraph may be the alternative ("`a` or `b`?"), so a yes does not say
 * which, unless it is one of the command's own `targets`. Telling those apart
 * takes reading the prose, so they get the card.
 *
 * Known to pass, for the same reason: a closing question that holds the
 * command without asking to run it ("Did you already run `a`?"), and an
 * alternative in plain words ("Keep it, or run `a`?").
 */
function asksToRun(message: string, command: string, targets: readonly string[]): boolean {
  if (message.includes(FENCED)) return false;
  const text = message.replace(FENCE, FENCED);
  const spans = [...text.matchAll(SPAN)];
  const last = spans.pop();
  const wanted = commandText(command);
  if (!last || last[1].includes("\n") || commandText(last[1]) !== wanted || !shownAsWritten(wanted)) return false;
  if (!QUESTION_END.test(text.slice(last.index + last[0].length))) return false;
  const paragraph = text.slice(0, last.index).split(/\n[ \t\r]*\n/).pop() ?? "";
  const start = last.index - paragraph.length;
  if (spans.some((span) => span.index + span[0].length > start && !targets.includes(span[1].trim()))) return false;
  // Any other backtick or fence can change which marks pair, and what is code.
  return !/`|~~~/.test(text.replace(SPAN, " ")) && !/\0|<[a-z/]/i.test(paragraph.replace(SPAN, " "));
}

export function consentedInChat(command: string, said: ChatTurn | undefined): boolean {
  if (!said || !YES.test(said.user) || HEDGE.test(said.user)) return false;
  // The yes is in what they wrote, not in a paste or in text the app put beside it.
  if (said.typed !== undefined && !YES.test(said.typed)) return false;
  if (UNJUDGED_LETTER.test(said.user)) return false;
  if (NEGATED.test(said.user) || CONDITION.test(said.user)) return false;
  // The box's question was never read for consent, only the prose around it.
  if (!said.assistant || said.onCard) return false;
  const targets = targetsOf(command);
  if (!targets || targets.length === 0) return false;
  if (!asksToRun(said.assistant, command, targets)) return false;
  const named = `${said.assistant}\n${said.user}`;
  return targets.every((t) => namedAsWord(named, t));
}
