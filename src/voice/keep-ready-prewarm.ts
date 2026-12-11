// Loads the in-process voice (Kokoro or Edge, the listening model, the
// live-caption model) before the first call, while "keep voice ready" is on
// (keep-ready.ts). It runs a call's own setup, initializeVoiceStack, with no
// one on the line, then lets go of every engine; warm-engines.ts holds the
// models, so the first real call leases the same ones and starts at once.
//
// It never downloads: when a model a call would load is not on disk yet, it
// does nothing, and the first call downloads it as before.
import { createLogger } from "../logger.js";
import type { VoiceSessionContext } from "./audio-ws.js";
import { modelExists } from "./stt-model-fetch.js";
import { tier4ModelDownloaded } from "./tier4/index.js";
import { vadModelExists } from "./vad-model-fetch.js";
import { initializeVoiceStack, isDefaultLocalVoice } from "./voice-session/model-init.js";
import type { ResolvedVoiceSettings } from "./voice-session/settings.js";
import type { SecretLookup } from "./voice-session/types.js";
import { whisperDownloadState, whisperModelExists } from "./whisper-model-fetch.js";

const logger = createLogger("voice.keep-ready");

/** Whether every model a call with these settings loads is already on disk,
 *  so setting one up downloads nothing. */
export async function voiceModelsOnDisk(s: ResolvedVoiceSettings): Promise<boolean> {
  if (!modelExists() || !vadModelExists()) return false;
  if (s.sttProvider === "browser") return true;
  if (!whisperModelExists({ variant: s.whisperModel })) return false;
  // The default Local voice fetches Parakeet in the background until it has
  // it (model-init.ts ensureSessionSpeechModel): that is the first call's job.
  if (isDefaultLocalVoice(s) && !whisperDownloadState("parakeet-v3").cached) return false;
  const usesKokoro = s.engine === "tier4" && (!s.tier4Provider || s.tier4Provider === "kokoro");
  if (usesKokoro && !(await tier4ModelDownloaded()).cached) return false;
  return true;
}

const quiet = () => {};

let inFlight: Promise<void> | null = null;

export function prewarmInProcessVoice(s: ResolvedVoiceSettings, getSecret: SecretLookup): Promise<void> {
  inFlight ??= run(s, getSecret).finally(() => { inFlight = null; });
  return inFlight;
}

async function run(s: ResolvedVoiceSettings, getSecret: SecretLookup): Promise<void> {
  if (!(await voiceModelsOnDisk(s))) {
    logger.info("[keep-ready] voice models not downloaded yet; the first call loads them");
    return;
  }
  const t0 = Date.now();
  const ctx = {
    sessionId: "keep-ready", device: "desktop", mode: "chat", clientStt: false,
    sendAudio: quiet, sendEvent: quiet,
  } as VoiceSessionContext;
  const stack = await initializeVoiceStack({
    ctx,
    voiceSettings: s,
    engine: s.engine,
    getSecret,
    ttsCallbacks: { onAudio: quiet, onIdle: quiet, onError: quiet },
    sttCallbacks: { onPartial: quiet, onError: quiet },
    vadCallbacks: { onSpeechStart: quiet, onSpeechEnd: quiet, onError: quiet },
    isClosed: () => false,
  });
  if (!stack) return;
  // Letting go hands each model to warm-engines.ts, which keeps it loaded.
  for (const engine of [stack.stt, stack.tts, stack.vad, stack.whisper]) {
    try { engine?.close(); } catch { /* nothing held */ }
  }
  logger.info(`[keep-ready] voice loaded ahead of the first call in ${Date.now() - t0} ms`);
}
