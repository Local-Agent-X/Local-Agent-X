// Strip non-speakable formatting (code, URLs, file paths, markdown,
// emojis, escapes) before sending to a TTS engine. The bridge formatter
// (Telegram MarkdownV2) escapes specials with \ — \., \!, \_, \( etc. —
// and SAPI reads each backslash as the literal word "backslash" ("loud and
// clear backslash"). The markdown-char strip below removes the
// underscore/star/etc. but NOT the leading backslash; drop all backslashes
// here so the special char that follows gets pronounced naturally.

// Links, for every engine and every model. A model that cites its sources
// inline (GPT-Sol in voice mode, 2026-12-02) put whole search-result URLs in
// its reply and the voice read them out character by character, links that
// were never on screen. A markdown link is said as its label, a web address
// as its site ("nytimes.com"), and a citation that is only sites in
// parentheses is dropped: the listener can't click it, and the page has the link.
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
    .replace(HOST_ONLY_CITATION, "")
    .replace(/\(\s*\)/g, "")
    .replace(/ {2,}/g, " ")
    .replace(/ +([.,;:!?])/g, "$1");
}

export function cleanForTTS(text: string): string {
  let clean = text;

  clean = clean.replace(/```[\s\S]*?```/g, "");                  // code blocks
  clean = clean.replace(/`[^`]+`/g, "");                          // inline code
  clean = linksForSpeech(clean);                                  // URLs + markdown links
  clean = clean.replace(/[\w/\\.-]+\.(?:html|js|ts|css|json|md|py|sh)\b/g, ""); // file paths
  clean = clean.replace(/workspace\/\S+/g, "");                  // workspace paths
  clean = clean.replace(/\([^)]{15,}\)/g, "");                   // long parenthetical text (>15 chars)
  clean = clean.replace(/\{[^}]*\}/g, "");                        // JSON/code in braces
  clean = clean.replace(/\[\[.*?\]\]/g, "");                      // tags
  clean = clean.replace(/[\u{1F300}-\u{1FAFF}☀-➿⏩-⏺]+/gu, ""); // emojis
  clean = clean.replace(/\\/g, "");                               // backslash escapes
  clean = clean.replace(/[*_`#~>]/g, "");                        // markdown formatting
  clean = clean.replace(/[—–]/g, ", ");                            // dashes → pause
  clean = clean.replace(/\b\d{4,}\b/g, "");                       // long numbers (ports, IDs)
  clean = clean.replace(/[^\x20-\x7E]/g, "");                    // non-printable/non-ASCII
  clean = clean.replace(/\s{2,}/g, " ");                          // collapse whitespace
  clean = clean.replace(/^\s*[-•]\s*/gm, "");                    // bullet points
  clean = clean.replace(/^\s*\d+\.\s*/gm, "");                   // numbered lists

  return clean.trim().slice(0, 2000);
}
