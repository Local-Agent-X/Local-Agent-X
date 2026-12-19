// How a cloud speech-to-text is told the names to expect
// (WhisperTranscriber.setVocabulary): OpenAI and Groq read a `prompt`, Mistral a
// `context_bias` list. Both take the likeliest names, so what is cut is least likely.

/** OpenAI's whisper-1 reads only the last 224 tokens of a prompt; this stays under it. */
export const VOCABULARY_PROMPT_MAX_CHARS = 700;
/** Mistral takes up to 100 context_bias entries a request. */
export const CONTEXT_BIAS_MAX = 100;

/** The sentence the names sit in, as the GPU sidecar's (python/voice/_server/vocabulary.py):
 *  a bare list of Title Case names made Whisper Title Case dictation. */
export const PROMPT_LEAD = "On this computer: ";
export const PROMPT_TAIL = ". okay, so go ahead and do that.";

/** The names as a prompt: as many whole ones as fit, likeliest first, in their
 *  sentence; "" when none. */
export function vocabularyPrompt(words: readonly string[]): string {
  const room = VOCABULARY_PROMPT_MAX_CHARS - PROMPT_LEAD.length - PROMPT_TAIL.length;
  let names = "";
  for (const w of words) {
    const next = names ? `${names}, ${w}` : w;
    if (next.length > room) continue;
    names = next;
  }
  return names ? PROMPT_LEAD + names + PROMPT_TAIL : "";
}
