// Does this message only ask something? A turn opened by one is answered, not
// acted on: question-turn-gate.ts lets it read and refuses what would change
// anything, the same line plan mode draws.
//
// Live 2026-12-11 (op_chat_turn_1216a539bfeb405b): the owner asked "so theres
// an eval running right now in the background?". The answer was in the first
// command's output, three seconds in. The model went on for 14+ steps: edited
// the eval harness, started a full test run and re-ran part of the eval, with
// no word to the owner for four minutes. The system prompt already said a
// question is answered in prose; a strong model broke it, and a weaker one
// would more often. So the line is drawn here, in code.
//
// Conservative on purpose. Many requests end in "?" ("can you post this on
// instagram?", "we need to move the site, right?"), and refusing real work is
// worse than letting a question run long. So a message reads as a question
// only when it ends in "?", carries no way of asking for something done, and
// no sentence in it opens with a verb that changes something. A read request
// that slips through ("show me my orders?") loses nothing: reads stay allowed.
//
// The lists are English, so finding no request in "Можешь отправить письмо?"
// says nothing: they had no word of it to read, and the work it asked for was
// refused. unreadByTheLists tells such a message, and the gate then refuses
// nothing and adds a note.

/** Ways of asking for something to be done, anywhere in the message. */
const REQUEST_PHRASING = new RegExp(
  [
    String.raw`\b(?:can|could|would|will|won't|cant|can't|couldn't|wouldn't)\s+(?:you|u|we)\b`,
    String.raw`\b(?:let'?s|lets)\b`,
    String.raw`\bplease\b|\bpls\b|\bplz\b`,
    String.raw`\b(?:i|we)\s+(?:want|need|would\s+like|'d\s+like|wanna)\b`,
    String.raw`\bi'd\s+like\b`,
    String.raw`\b(?:need|want)\s+(?:you|u)\s+to\b`,
    String.raw`\bgo\s+ahead\b|\bdo\s+it\b|\bdo\s+that\b|\bdo\s+this\b|\bmake\s+sure\b|\bfor\s+me\b`,
    String.raw`\b(?:mind|try)\s+\w+ing\b`,
    String.raw`\bhow\s+about\s+(?:if\s+)?(?:you|u|we)\b`,
    // "What about if you send them to me on WhatsApp?" (2026-12-17) asked for a
    // send and was refused as a question.
    String.raw`\bwhat\s+(?:about\s+)?if\s+(?:you|u|we)\b`,
    String.raw`\bwhy\s+(?:don'?t|not)\s+(?:you|u|we)\b`,
    String.raw`\b(?:is|would)\s+(?:it|there)\s+(?:be\s+)?(?:possible|a\s+way)\b`,
    String.raw`\bany\s+(?:chance|way)\s+(?:you|u|we)\b`,
    String.raw`\b(?:are|r)\s+(?:you|u)\s+able\s+to\b`,
    String.raw`\bdo\s+(?:you|u)\s+mind\b`,
  ].join("|"),
  "i",
);

/** Verbs that change something, as the first word of a sentence ("fix it."). */
const CHANGING_VERBS = new Set([
  "add", "apply", "book", "build", "buy", "cancel", "change", "clean", "clear", "commit", "configure",
  "connect", "copy", "create", "delete", "deploy", "disable", "download", "draft", "edit", "email",
  "enable", "fix", "forward", "generate", "implement", "import", "install", "kill", "launch", "make",
  "merge", "migrate", "move", "order", "pay", "post", "publish", "push", "put", "refactor", "reinstall",
  "remove", "rename", "reply", "reset", "restart", "revert", "rewrite", "run", "save", "schedule", "send",
  "set", "setup", "ship", "start", "stop", "submit", "switch", "text", "toggle", "turn", "uninstall",
  "update", "upgrade", "upload", "write",
]);

/** Leading words that do not decide what a sentence asks ("ok so fix it"). */
const FILLER = new Set(["ok", "okay", "so", "and", "but", "also", "then", "now", "yes", "yeah", "yep", "alright", "hey", "yo", "well", "just", "oh", "wait", "hmm", "um"]);

function firstRealWord(sentence: string): string {
  const words = sentence.toLowerCase().replace(/[^a-z'\s-]/g, " ").split(/\s+/).filter(Boolean);
  return words.find((w) => !FILLER.has(w)) ?? "";
}

/** True when the message only asks: it ends in a question, asks for nothing
 *  to be done, and orders no change. */
export function asksOnly(message: string): boolean {
  const text = message.trim();
  if (!/\?[\s)"'*_]*$/.test(text)) return false;
  if (REQUEST_PHRASING.test(text)) return false;
  const sentences = text.split(/(?<=[.!?;:\n])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  return !sentences.some((s) => CHANGING_VERBS.has(firstRealWord(s)));
}

/** Two letters in a row of a script other than Latin, inside a longer token too
 *  (Chinese puts no spaces between words). A lone Ω, or the one in "kΩ", is a sign.
 *  By script extensions (scx), so the ー of カード counts as Japanese. */
const OTHER_SCRIPT_RUN = /(?:(?![\p{scx=Latin}\p{scx=Common}\p{scx=Inherited}])\p{L}\p{M}*){2}/u;

/** A file name, an address or a version: a token with a dot, an underscore or an
 *  @ inside it, or digits between its letters. A dot that ends a word is not inside. */
const NAME_TOKEN = /(?<=[\p{L}\p{M}\p{N}])[._@](?=[\p{L}\p{N}])|(?<=[\p{L}\p{M}])\p{N}+(?=\p{L})/u;

/** Any Latin letter that is not in such a token. Which Latin words are English is
 *  not judged: a capital, a hyphen, an accent or a single letter ("r u") is typed
 *  in English questions as well. */
function hasLatinText(text: string): boolean {
  return text.split(/\s+/).some((token) => /\p{Script=Latin}/u.test(token) && !NAME_TOKEN.test(token));
}

/** A question opened the Spanish way: ¿ straight before a letter, where a sentence or a clause can start. */
const OPENED_IN_SPANISH = /(?:^|[\s\p{P}])¿(?=\p{L})/u;

/**
 * True when the English lists had nothing in this message to read, so that
 * asksOnly's yes is no evidence. Either
 *   - it has text in another script and no Latin letter outside a file name, an
 *     address or a version; or
 *   - it opens a question with "¿".
 *
 * What that costs. Still refused: a request that names anything in Latin letters
 * ("Можешь отправить письмо в IT отдел?"), and one in Latin letters with no "¿"
 * ("Kannst du die Mail schicken?"), which nothing here tells from "Eta?". Let
 * through with a note: a lone name ("Анна?", "东京?"), a name beside a file
 * ("Анна report.pdf?"), an English word glued by a dot to another script
 * ("Привет.Meaning?"), and an English question opened with "¿" or quoting one
 * ("¿is the eval still running?", "what does ¿Qué tal? mean?").
 */
export function unreadByTheLists(message: string): boolean {
  const text = message.trim();
  if (OPENED_IN_SPANISH.test(text)) return true;
  return OTHER_SCRIPT_RUN.test(text) && !hasLatinText(text);
}
