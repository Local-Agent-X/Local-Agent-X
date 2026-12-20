// In-process Tier-4 / CPU speaker: streams reply text to the TTS engine. Split out
// of voice-session/index.ts.
//
// The reply goes to the engine a sentence at a time (sentence-chunker.ts), the same
// pieces the GPU sidecar speaker sends.

import { type TurnSpeaker } from "./turn-runner.js";
import { createSentenceChunker } from "./sentence-chunker.js";

interface SpeakTarget { speak(text: string, opts?: { voice?: string }): void }

/** `getTts` is a getter because the engine is assigned after model init; the
 *  speaker is created earlier and no-ops until it's ready. */
export function createTier4Speaker(getTts: () => SpeakTarget | null | undefined): TurnSpeaker {
  let ttsQueued = false;
  // This turn's voice when it is not the session's (a room agent's line).
  let turnVoice: string | undefined;
  const chunker = createSentenceChunker((text) => {
    const tts = getTts();
    if (!tts) return;
    if (turnVoice) tts.speak(text, { voice: turnVoice }); else tts.speak(text);
    ttsQueued = true;
  });
  return {
    reset() { chunker.reset(); ttsQueued = false; turnVoice = undefined; },
    useVoice(voice) { turnVoice = voice; },
    feed(delta) { if (getTts()) chunker.feed(delta); },
    flushTail: () => chunker.flushTail(),
    hasQueued() { return ttsQueued; },
  };
}
