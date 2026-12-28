// GPU-mode voice session.
//
// All speech work (VAD + STT + TTS) happens in the Python sidecar; this
// module is a thin orchestrator that wires the bridge's events to the
// browser-facing WS events and runs the LLM turn between final transcript
// and first TTS sentence.
//
// The CPU-mode createVoiceSessionFactory in voice-session.ts dispatches
// here when LAX_VOICE_GPU=1. Both modes implement the same VoiceSession
// shape, so audio-ws.ts doesn't need to know which path is active.

import type { VoiceSession, VoiceSessionContext } from "./audio-ws.js";
import { createGPUBridge, type GPUBridge } from "./gpu-bridge.js";
import { createMicBacklog, EARLY_MIC_SECONDS, NAME_HINTS_WAIT_MS, settledWithin } from "./mic-backlog.js";
import { createVoiceTurnMachine, type TurnSpeaker } from "./voice-session/turn-runner.js";
import { createSentenceChunker } from "./voice-session/sentence-chunker.js";
import { registerVoiceSpeaker, unregisterVoiceSpeaker } from "./proactive-registry.js";
import { resolveVoiceSettings, type ResolvedVoiceSettings } from "./voice-session/settings.js";
import { speakableVoice, withAgentVoice } from "./voice-session/agent-voice.js";
import { createBargeInConfirm, createNearFieldGate, trimQuietEdges } from "./voice-session/near-field-gate.js";
import type { VoiceTurnRunner } from "./voice-session/index.js";
import { sttVocabularyFor } from "./stt-vocabulary.js";

import { createLogger } from "../logger.js";
const logger = createLogger("voice.gpu-session");
export function createGpuSession(ctx: VoiceSessionContext, runTurn: VoiceTurnRunner): VoiceSession {
  // The phone transcribes on-device (ADR 0010 in agentxos-mobile): its words arrive as
  // `transcript` frames, its mic audio is not ours to transcribe, and the sidecar never
  // loads its STT model for this call. Speaking stays here.
  const clientStt = ctx.clientStt === true;
  let bridge: GPUBridge | null = null;
  // The sidecar is ready and has been sent the early audio: frames go straight to it.
  let live = false;
  // Settles once the sidecar has the names the user is likely to say; null when none are due.
  let namesSent: Promise<void> | null = null;
  let closed = false;
  let pendingTtsCount = 0;
  // True between the sidecar's speech_start and speech_end. Streaming
  // partials outside that window are decoder noise (TTS speaker echo,
  // trailing audio after an endpoint reset) — never a real utterance, since
  // finals come from the sidecar's own endpointed transcription.
  let inUtterance = false;
  // When the utterance being heard began, by the sidecar or the phone's recognizer.
  let beganAt: number | undefined;
  let nextSentenceId = 1;
  // Every piece up to this id belongs to a reply that was cancelled. The sidecar acts on
  // a cancel when its loop gets to it, which can be seconds later (it was transcribing
  // the user's barge-in on the GPU the cloned voice was using), and by then it has
  // synthesized and sent those pieces: the user heard the cancelled reply, then the one
  // that replaced it (2026-11-10). So what a cancelled piece sends is dropped here.
  let cancelledThroughId = 0;
  // What the user says before the sidecar is ready. On a cold start it loads its speech
  // model for the call (~3 s), and the phone already shows "Listening": only the first 17
  // frames were kept, so the first words of a call were lost (2026-11-16). Now the newest
  // EARLY_MIC_SECONDS are kept and fed in at ready.
  const micBacklog = createMicBacklog({ newestSeconds: EARLY_MIC_SECONDS });
  // The drained audio, for the near-field gate, until the sidecar has heard it all: its
  // speech_start comes after those frames went by. An utterance that begins meanwhile
  // starts from them instead of from silence that follows them.
  let backlog: Int16Array[] | null = null;
  // The utterance began in that audio: where in it the words start is not known here.
  let fromBacklog = false;

  // Background-voice filter, the same one the in-process engine runs: the
  // sidecar's VAD answers "is this speech?", not "is this the person at the
  // mic?", so in a noisy room every nearby talker cut off replies and became a
  // turn. A new utterance interrupts the reply only once enough near-field
  // (loud) audio arrives, and a final whose utterance was far-field (quiet) is
  // dropped. Every voice mode today is the user talking to the agent; a
  // translator mode must not run this, since there the other person's voice
  // is the input.
  //
  // The bar is 20% of the user's level (~14 dB below them), not the in-process
  // engine's 40%: a handheld phone's distance from the mouth swings far more
  // than a desk mic's, and at 40% the user's own "Did you get that?" (0.056
  // against a level of 0.23) was dropped as background (2026-11-03). A talker
  // across the room is ~20 dB below a phone held to the mouth.
  const nearField = createNearFieldGate({ relativeRatio: 0.2 });
  const bargeIn = createBargeInConfirm(nearField);
  const utterance: Int16Array[] = [];
  let utteranceSamples = 0;
  const MAX_UTTERANCE_SAMPLES = 16000 * 30;

  // Per-session voice settings. Initialized from the SERVER-side persisted
  // choice (settings.json ttsVoice) so transports that never send a
  // voice_settings message — the mobile app over the broker — still speak
  // the user's picked voice (e.g. a vx: clone) instead of the sidecar
  // default. Browser sessions override live via the voice_settings WS
  // message as before. Undefined = sidecar env default. A call in a personal
  // agent's chat starts in that agent's voice (agent-voice.ts).
  let voiceOverride: string | undefined;
  let speedOverride: number | undefined;
  let settings: ResolvedVoiceSettings | null = null;
  try {
    settings = withAgentVoice(resolveVoiceSettings(), ctx.sessionId);
    const persisted = settings.ttsVoice;
    if (persisted) {
      voiceOverride = persisted;
      logger.info(`[gpu-session] ${ctx.sessionId}: initial voice from settings → ${persisted}`);
    }
  } catch { /* unreadable settings — sidecar default */ }

  // GPU speaker: the reply a sentence at a time (sentence-chunker.ts). Each piece bumps
  // pendingTtsCount; onAudioDone counts it back down and signals the machine when the
  // queue empties.
  // What this reply has said so far is the context the sidecar's Whisper hears the
  // user's next words in (python/voice/_server/models.py _transcribe).
  let queuedThisTurn = false;
  let spokenThisReply = "";
  // This turn's voice when it is not the call's (a room agent's line).
  let turnVoice: string | undefined;
  const chunker = createSentenceChunker((text) => {
    if (!bridge) return;
    pendingTtsCount++;
    bridge.speak(text, nextSentenceId++, { voice: turnVoice ?? voiceOverride, speed: speedOverride });
    queuedThisTurn = true;
    spokenThisReply = `${spokenThisReply} ${text}`.trim();
    if (!clientStt) bridge.setSttContext(spokenThisReply);
  });
  const speaker: TurnSpeaker = {
    reset() { chunker.reset(); queuedThisTurn = false; spokenThisReply = ""; turnVoice = undefined; },
    useVoice(voice) { turnVoice = voice; },
    feed: (delta) => chunker.feed(delta),
    flushTail: () => chunker.flushTail(),
    hasQueued() { return queuedThisTurn; },
    pendingCount() { return pendingTtsCount; },
  };

  const machine = createVoiceTurnMachine({
    ctx,
    runTurn,
    speaker,
    cancelTts: () => {
      cancelledThroughId = nextSentenceId - 1;
      // Late audio_done callbacks from the killed turn don't bleed into the next. Only
      // with a real cancel: words over a question cancel nothing, and what is left of
      // the question still counts down to its end.
      pendingTtsCount = 0;
      try { bridge?.cancelTTS(); } catch { /* already idle */ }
    },
    isClosed: () => closed,
    logger,
  });
  /** Sends what was said before ready, all at once: the sidecar works through it in its
   *  own process, so here it costs only the sending. */
  function sendEarlyAudio(): void {
    if (closed) return;
    const early = micBacklog.take();
    logger.info(`[gpu-session] ${ctx.sessionId}: draining ${early.length} pending frames`);
    if (early.length > 0) backlog = early;
    early.forEach((f, i) => {
      if (i < early.length - 1) bridge?.feedAudio(f);
      else bridge?.feedAudio(f, () => { backlog = null; });
    });
    live = true;
  }
  // A line in another voice (a room agent's reply) is said in it where the sidecar can.
  registerVoiceSpeaker(ctx.sessionId, (text, opts) => machine.speakProactive(text, settings ? speakableVoice(opts?.voice, settings) : undefined));

  bridge = createGPUBridge({
    onReady: (gpu) => {
      ctx.sendEvent({ type: "voice_ready", ttsSampleRate: bridge!.ttsSampleRate, gpu });
      ctx.sendEvent({ type: "stt_model_ready" });
      ctx.sendEvent({ type: "tts_model_ready" });
      ctx.sendEvent({ type: "vad_model_ready" });
      logger.info(`[gpu-session] ${ctx.sessionId}: bridge ready (gpu=${gpu})`);
      if (namesSent) void settledWithin(namesSent, NAME_HINTS_WAIT_MS).then(sendEarlyAudio);
      else sendEarlyAudio();
    },
    onSpeechStart: () => {
      inUtterance = true;
      beganAt = Date.now();
      ctx.sendEvent({ type: "vad_speech_start" });
      // Barge-in waits for near-field confirmation (onMicFrame).
      bargeIn.reset();
      utterance.length = 0;
      utteranceSamples = 0;
      fromBacklog = backlog !== null;
      for (const f of backlog ?? []) { utterance.push(f); utteranceSamples += f.length; }
    },
    onSpeechEnd: () => { inUtterance = false; ctx.sendEvent({ type: "vad_speech_end" }); },
    onPartial: (text) => { if (inUtterance) ctx.sendEvent({ type: "partial", text }); },
    onFinal: (text, ms) => {
      if (utteranceSamples > 0) {
        const pcm = new Int16Array(utteranceSamples);
        let at = 0;
        for (const f of utterance) { pcm.set(f, at); at += f.length; }
        utterance.length = 0;
        utteranceSamples = 0;
        const nf = nearField.accept(fromBacklog ? trimQuietEdges(pcm) : pcm);
        logger.info(`[gpu-session] ${ctx.sessionId}: utterance loudness=${nf.loudness.toFixed(4)} floor=${nf.floor.toFixed(4)} ${nf.pass ? "kept" : "dropped"}`);
        if (!nf.pass) {
          logger.info(`[gpu-session] ${ctx.sessionId}: dropped far-field utterance "${text.slice(0, 40)}" (loudness=${nf.loudness.toFixed(4)} < floor=${nf.floor.toFixed(4)})`);
          machine.discardUtterance("far-field utterance");
          return;
        }
      }
      // Said before ready, so before any reply its barge-in could have cut off: it cuts
      // off the reply to the sentence before it now, and the turn carries on with both.
      // The machine ignores a final that arrives during a turn, so the second of two
      // sentences was lost. The in-process session does the same (deliverTranscript).
      if (fromBacklog && text.trim()) machine.interrupt();
      // The machine emits the `final` event (with sttMs) after its guards.
      void machine.handleFinalTranscript(text, ms, beganAt);
    },
    onAudioChunk: (pcm, sr, id /*, isFinal */) => {
      if (id <= cancelledThroughId) return;
      ctx.sendAudio(pcm);
      machine.noteAudioShipped((pcm.length / (sr || 24000)) * 1000);
    },
    onAudioDone: (sentenceId, _ms, _cancelled) => {
      // A cancelled piece finishing late is not one of the current reply's.
      if (sentenceId <= cancelledThroughId) return;
      pendingTtsCount = Math.max(0, pendingTtsCount - 1);
      // Last chunk drained — the machine's drain signal (it gates on llmDone +
      // an active turn internally and schedules the real end-of-playback).
      if (pendingTtsCount === 0) machine.markTtsDrained();
    },
    onTtsFallback: (from, to, reason) => {
      ctx.sendEvent({ type: "tts_fallback", from, to, reason });
    },
    onSttFallback: (to, reason) => {
      ctx.sendEvent({ type: "stt_fallback", to, reason });
    },
    onError: (message) => {
      ctx.sendEvent({ type: "voice_error", message });
    },
    onDisconnect: () => {
      // `cause` lets the phone offer to start it (agentxos VoiceErrorCause).
      if (!closed) ctx.sendEvent({ type: "voice_error", message: "The voice system on your computer stopped.", cause: "voice-system-off" });
    },
  }, undefined, { stt: !clientStt });

  // The names the user is likely to say (Handler mode's apps and windows), once the
  // sidecar is up. The early audio waits for them, but only so long (onReady).
  if (!clientStt && ctx.vocabulary) {
    namesSent = Promise.all([bridge.ready(), sttVocabularyFor(ctx)]).then(([, words]) => {
      if (!closed && words.length > 0) bridge?.setSttVocabulary(words);
    }).catch(() => { /* the bridge failed to start: reported below */ });
  }

  bridge.ready().catch((e: Error & { code?: string }) => {
    // ECONNREFUSED here means the user opted into GPU voice but hasn't
    // started the Python sidecar — log at info, not error, so it doesn't
    // look like a runtime fault. The UI still gets a clear voice_error
    // event so the user sees what's wrong without digging in server logs.
    if (e.code === "ECONNREFUSED") {
      logger.info(`[gpu-session] ${ctx.sessionId}: GPU sidecar not running on :${process.env.LAX_VOICE_PORT || 7008}`);
      if (!closed) ctx.sendEvent({ type: "voice_error", message: "The voice system on your computer isn't running.", cause: "voice-system-off" });
      return;
    }
    logger.error(`[gpu-session] ${ctx.sessionId}: bridge init failed: ${e.message}`);
    if (!closed) ctx.sendEvent({ type: "voice_error", message: `GPU sidecar unavailable: ${e.message}. Make sure the Python sidecar is running on ${process.env.LAX_VOICE_PORT || 7008}.` });
  });

  return {
    onMicFrame(frame: Int16Array) {
      if (closed || clientStt) return;
      if (!live) {
        micBacklog.hold(frame);
        return;
      }
      bridge?.feedAudio(frame);
      if (!inUtterance) return;
      if (utteranceSamples + frame.length <= MAX_UTTERANCE_SAMPLES) {
        utterance.push(new Int16Array(frame));
        utteranceSamples += frame.length;
      }
      if (bargeIn.frame(frame)) machine.interrupt();
    },

    onEndOfSpeech() {
      if (!closed && !clientStt) bridge?.flush();
    },

    // The phone's own recognizer (clientStt). It has already dropped background talkers
    // and noise, so a final is the user's words. A non-final frame says the user started
    // talking: that is the barge-in, since the phone's audio no longer reaches us. An
    // empty final is an utterance the phone heard nothing in.
    onTranscript(text: string, isFinal: boolean) {
      if (closed || !clientStt) return;
      const t = text.trim();
      if (!isFinal) {
        beganAt ??= Date.now();
        machine.interrupt();
        if (t) ctx.sendEvent({ type: "partial", text: t });
        return;
      }
      const saidAt = beganAt;
      beganAt = undefined;
      if (!t) {
        machine.discardUtterance("phone heard nothing");
        return;
      }
      // With no frame before it, when they began isn't known.
      void machine.handleFinalTranscript(t, undefined, saidAt);
    },

    onAttach: (attachments) => machine.attach(attachments),
    onCameraFrame: (frame) => machine.setCameraFrame(frame),
    onCameraWatchStop: () => machine.cancelCameraWatch(),

    onVoiceSettings(settings) {
      if (settings.voice) voiceOverride = settings.voice;
      if (typeof settings.speed === "number" && settings.speed > 0.5 && settings.speed < 2.0) {
        speedOverride = settings.speed;
      }
      logger.info(`[gpu-session] ${ctx.sessionId}: voice settings → voice=${voiceOverride || "(default)"} speed=${speedOverride ?? "(default)"}`);
    },

    close() {
      if (closed) return;
      closed = true;
      unregisterVoiceSpeaker(ctx.sessionId);
      machine.close();
      try { bridge?.close(); } catch {}
      micBacklog.clear();
    },
  };
}
