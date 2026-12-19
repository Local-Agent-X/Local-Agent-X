// The names a voice session's speech-to-text is told to expect, by the list its
// client asked for in `hello` (VoiceSessionContext.vocabulary). One answer for
// every engine: the GPU sidecar (gpu-session.ts) and the in-process one
// (voice-session/index.ts) each hand it to their recognizer.
import type { VoiceSessionContext } from "./audio-ws.js";
import { driveVocabulary } from "../drive-mode/vocabulary.js";

/** The names, likeliest first; none for a session that asked for no list. */
export async function sttVocabularyFor(ctx: Pick<VoiceSessionContext, "vocabulary">): Promise<string[]> {
  if (ctx.vocabulary === "handler") return driveVocabulary();
  return [];
}
