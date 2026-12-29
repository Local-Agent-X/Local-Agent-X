// Unified TTS entry point. Bridges (Telegram/WhatsApp) can ONLY use
// server-side TTS — there's no browser to run window.speechSynthesis on
// the user's behalf.
//
// Probe order is user-configurable via config.bridgeVoicePreference. The
// preferred engine is tried first; the others remain in the chain as a
// fallback so an unhealthy preference doesn't silence the bridge. After
// the sidecar tier, falls through to local-binary engines (Kokoro/Piper),
// then Windows SAPI as the always-available floor.

import { createLogger } from "../logger.js";
import { detectCapabilities } from "./capabilities.js";
import { trySidecarSynth, tryLiteSynth } from "./tts-sidecars.js";
import { synthesizeKokoro, synthesizePiper, synthesizeWinSapi } from "./tts-local.js";
import { synthesizeXai } from "./tts-xai.js";
import { cleaningSkips, englishVoiceSkips, linksForSpeech } from "./text-cleaning.js";

const logger = createLogger("voice");

type EngineId = "voxcpm" | "chatterbox" | "lite" | "xai";

/** The voices known to speak more than English. The rest are English ones
 *  (Lite is Kokoro told "en-us", xAI is asked for "en"), as every voice in
 *  tts-local.ts is. */
const MANY_LANGUAGES: ReadonlySet<EngineId> = new Set(["voxcpm"]);

/** `unsaid`: the voice that spoke left some of the text out (a script it
 *  can't speak, a block of code), so the listener needs the text too. */
export interface SpokenText {
  audio: Buffer;
  unsaid: boolean;
}

export async function synthesize(
  text: string,
  voice?: string,
  speed?: number,
): Promise<SpokenText> {
  const original = text;
  text = linksForSpeech(text);
  const vxPort = Number(process.env.LAX_VOXCPM_PORT) || 7013;
  const cbPort = Number(process.env.LAX_CHATTERBOX_PORT) || 7010;
  const litePort = Number(process.env.LAX_VOICE_PORT) || 7008;

  const ENGINE: Record<EngineId, () => Promise<Buffer | null>> = {
    voxcpm:     () => trySidecarSynth(vxPort, "voxcpm", text),
    chatterbox: () => trySidecarSynth(cbPort, "chatterbox", text),
    lite:       () => tryLiteSynth(litePort, text, voice, speed),
    xai:        () => synthesizeXai(text, voice),
  };

  // Default chain (auto) is voxcpm→chatterbox→lite — primary clone engine,
  // then the backup clone engine, then the built-in Kokoro voice. xAI is
  // opt-in only (bridgeVoicePreference="xai"); not in the auto chain because
  // remote round-trips lose to local sidecars on the dev setup.
  let preference: "auto" | EngineId = "auto";
  try {
    const { getRuntimeConfig } = await import("../config.js");
    preference = getRuntimeConfig().bridgeVoicePreference ?? "auto";
  } catch {}

  const baseOrder: EngineId[] = ["voxcpm", "chatterbox", "lite"];
  const order: EngineId[] = preference === "auto"
    ? baseOrder
    : [preference, ...baseOrder.filter(e => e !== preference)];

  for (const id of order) {
    const buf = await ENGINE[id]();
    if (buf) return { audio: buf, unsaid: !MANY_LANGUAGES.has(id) && englishVoiceSkips(text) };
  }

  const caps = await detectCapabilities();
  logger.info(`[synthesize] sidecars unavailable, caps.tts=${caps.tts}`);
  const local = (audio: Buffer): SpokenText => ({ audio, unsaid: englishVoiceSkips(text) || cleaningSkips(original) });
  if (caps.tts === "kokoro") return local(synthesizeKokoro(text, voice || "am_onyx", speed || 0.95));
  if (caps.tts === "piper") return local(synthesizePiper(text));

  if (process.platform === "win32") {
    const sapi = synthesizeWinSapi(text);
    if (sapi.length > 0) return local(sapi);
  }
  logger.warn(`[synthesize] no TTS engine reachable — returning empty buffer (caller will fall back to text)`);
  return { audio: Buffer.alloc(0), unsaid: true };
}
