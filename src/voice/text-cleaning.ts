// Strip non-speakable formatting (code, URLs, file paths, markdown,
// emojis, escapes) before sending to a TTS engine. The bridge formatter
// (Telegram MarkdownV2) escapes specials with \ — \., \!, \_, \( etc. —
// and SAPI reads each backslash as the literal word "backslash" ("loud and
// clear backslash"). The markdown-char strip below removes the
// underscore/star/etc. but NOT the leading backslash; drop all backslashes
// here so the special char that follows gets pronounced naturally.
//
// What it strips is formatting, never what the text says. Until 2026-12-28 it
// also dropped numbers of four digits and more, letters outside ASCII and long
// brackets, so a draft read aloud on the fallback voices lost "$1500", "José"
// and "(call me first if it is late)" with nobody told.

// Links, for every engine and every model. A model that cites its sources
// inline (GPT-Sol in voice mode, 2026-12-02) put whole search-result URLs in
// its reply and the voice read them out character by character, links that
// were never on screen. A markdown link is said as its label, a web address
// as its site ("nytimes.com"). In a call a citation that is only sites in
// parentheses is dropped: the listener can't click it, and the page has the
// link. A voice note is heard on its own and may be a draft read back, where
// "(example.com)" is part of what will be sent, so there it is said.
const URL_CHARS = String.raw`[^\s<>"'()\[\]]`;
const SCHEME_URL = new RegExp(String.raw`(?:https?:\/\/|www\.)${URL_CHARS}+`, "gi");
const COMMON_TLD = "com|org|net|io|ai|dev|gov|edu|co|us|uk|ca|de|app|info|me|tv|news|ly|gg|xyz";
const BARE_URL_WITH_PATH = new RegExp(String.raw`\b((?:[a-z0-9-]+\.)+(?:${COMMON_TLD}))\/${URL_CHARS}*`, "gi");
const HOST = String.raw`(?:[a-z0-9-]+\.)+[a-z]{2,}`;
const HOST_ONLY_CITATION = new RegExp(String.raw`\s*\(\s*${HOST}(?:\s*[,;]\s*${HOST})*\s*\)`, "gi");

/** The site a web address names, without "www." and without the punctuation
 *  the sentence put after it. */
function siteOf(url: string): string {
  const trailing = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
  const bare = url.slice(0, url.length - trailing.length);
  const host = bare.replace(/^https?:\/\//i, "").replace(/^www\./i, "").split(/[/?#]/)[0];
  return host + trailing;
}

/** `text` with every link turned into words a voice can say. */
export function linksForSpeech(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(SCHEME_URL, siteOf)
    .replace(BARE_URL_WITH_PATH, (m: string, host: string) => host + (/[.,;:!?]+$/.exec(m)?.[0] ?? ""))
    .replace(/\(\s*\)/g, "")
    .replace(/ {2,}/g, " ")
    .replace(/ +([.,;:!?])/g, "$1");
}

/** The same for a reply spoken in a live call, without the citations. */
export function linksForCall(text: string): string {
  return linksForSpeech(linksForSpeech(text).replace(HOST_ONLY_CITATION, ""));
}

/** A fenced block, and the language it names. */
const FENCED = /```([^\n`]*)\n([\s\S]*?)```/g;
/** Fences that hold words to be read, such as a draft; any other language is code. */
const WORDS_FENCE = /^(?:|te?xt|plain(?:text)?|markdown|md|e-?mail|eml)$/i;

const holdsCode = (language: string): boolean => !WORDS_FENCE.test(language.trim());

/** A letter of a script that is not Latin. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/** Whether an English voice leaves some of `text` unsaid. Asked for "Hello
 *  山田" or "Hello Привет", Windows' voice says "Hello" and stops (measured
 *  2026-12-28); Kokoro and Piper turn text into English sounds the same way.
 *  Accented Latin letters ("José", "Müller") they say. */
export function englishVoiceSkips(text: string): boolean {
  return OTHER_SCRIPT.test(text);
}

/** Whether cleanForTTS leaves out a block of code. */
export function cleaningSkips(text: string): boolean {
  return [...text.matchAll(FENCED)].some((block) => holdsCode(block[1]));
}

/** `text` as one line of plain words for an engine that reads what it is given. */
export function cleanForTTS(text: string): string {
  let clean = text.replace(/\r\n?/g, "\n");

  clean = clean.replace(FENCED, (_block, language: string, body: string) => (holdsCode(language) ? "\n" : body));
  clean = linksForSpeech(clean);                                  // URLs + markdown links
  clean = clean.replace(/\[\[[a-z][a-z0-9_:.-]*\]\]/g, "");       // tags
  // A file by its name, without the folders in front of it.
  clean = clean.replace(/(?:\b[A-Za-z]:)?(?:[\w.~-]*[\\/])+([\w-][\w.-]*\.(?:html|js|ts|css|json|md|py|sh))\b/g, "$1");
  clean = clean.replace(/\bworkspace\/(?:[^\s/]*\/)*/g, "");
  clean = clean.replace(/[\u{1F300}-\u{1FAFF}☀-➿⏩-⏺\uFE0F]+/gu, ""); // emojis

  // Marks that only format: at the start of a line, or around words.
  clean = clean.replace(/^[ \t]*(?:#{1,6}|>+|[-•*+])[ \t]+/gm, "");
  clean = clean.replace(/\*\*|__|~~|`/g, "");
  clean = clean.replace(/(?<![\p{L}\p{N}])[*_]+(?=\S)|(?<=\S)[*_]+(?![\p{L}\p{N}])/gu, "");
  clean = clean.replace(/\\(?=[\p{L}\p{N}])/gu, " ").replace(/\\/g, ""); // backslash escapes
  clean = clean.replace(/<([^<>\s]+@[^<>\s]+)>/g, "$1");           // "Jane <jane@example.com>"
  clean = clean.replace(/[{}]/g, " ");

  clean = clean.replace(/(\d)\s*[—–]\s*(?=\p{Sc}?\d)/gu, "$1 to ");  // "$10–$15"
  clean = clean.replace(/\s*[—–]\s*/g, ", ");                      // dashes → pause
  clean = clean.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  // A line that ends without a mark still ends: said as a pause, not run into the next.
  clean = clean.replace(/([\p{L}\p{N}])[ \t]*\n[ \t]*\n\s*/gu, "$1. ").replace(/([\p{L}\p{N}])[ \t]*\n\s*/gu, "$1, ");
  clean = clean.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cf}]/gu, "");

  return clean.trim();
}
