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
