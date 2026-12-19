// Offline Whisper wrapper for utterance-level post-correction.
//
// Zipformer streaming STT gives us live partials with low WER-vs-latency
// tradeoff but ~10-12% word errors on conversational speech. Whisper
// tiny.en gets ~5-7% WER — we invoke it once per utterance (between VAD
// speech-start and speech-end) to produce the authoritative final
// transcript that the agent acts on. The same wrapper runs NVIDIA's
// Parakeet (variant parakeet-v3), a transducer sherpa-onnx loads with a
// different model config (modelFields below).
//
// Whisper is synchronous: acceptWaveform + decode blocks the Node event
// loop for ~150-300ms per utterance on CPU. We serialize via a promise
// chain so the mic keeps flowing while one job finishes before the next
// starts; concurrent jobs would corrupt the internal stream state.
//
// GPU opt-in: defaults to provider:cpu. Users opt into CUDA/DirectML via
// LAX_VOICE_WHISPER_DEVICE. If the GPU EP fails to bind we fall back to
// cpu once so the user still gets transcripts.

import { createRequire } from "node:module";
import type { WhisperModelPaths } from "./whisper-model-fetch.js";
import { leaseEngineSync } from "./warm-engines.js";

const requireCJS = createRequire(import.meta.url);

export type WhisperProvider = "cpu" | "cuda" | "dml" | "coreml";

export const VALID_WHISPER_PROVIDERS: ReadonlySet<WhisperProvider> = new Set<WhisperProvider>([
  "cpu", "cuda", "dml", "coreml",
]);

export const DEFAULT_WHISPER_PROVIDER: WhisperProvider = "cpu";

function normalizeProvider(v: unknown): WhisperProvider | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim().toLowerCase();
  if (!trimmed) return undefined;
  return VALID_WHISPER_PROVIDERS.has(trimmed as WhisperProvider)
    ? (trimmed as WhisperProvider)
    : undefined;
}

export interface WhisperTranscriberOptions {
  /** Override the ONNX execution provider. Falls back to env, then "cpu". */
  provider?: WhisperProvider;
  /** Whisper's language; "" detects it (multilingual models). Default "en". */
  language?: string;
}

/**
 * Pick the requested execution provider with caller > env > default
 * precedence. Mirrors `resolveWhisperVariant` in whisper-model-fetch.ts so
 * both knobs share the same shape (trim+lowercase+validate, invalid values
 * fall through silently). The returned value is what the caller should
 * try first; fallback to cpu on actual init failure is handled by
 * `createWhisperTranscriber`.
 */
export function resolveWhisperProvider(
  opts: WhisperTranscriberOptions = {},
): WhisperProvider {
  return normalizeProvider(opts.provider)
    ?? normalizeProvider(process.env.LAX_VOICE_WHISPER_DEVICE)
    ?? DEFAULT_WHISPER_PROVIDER;
}

export interface WhisperTranscriber {
  /** Transcribe a completed utterance. Samples must be 16kHz Int16 mono. */
  transcribe(pcm: Int16Array): Promise<string>;
  /** Names the user is likely to say, likeliest first, for the next transcriptions.
   *  The cloud engines take them as a hint (stt-providers/vocabulary.ts). Local
   *  sherpa-onnx Whisper has none: its offline recognizer takes no prompt (only its
   *  transducer models take hotwords), so it hears without them. */
  setVocabulary?(words: readonly string[]): void;
  close(): void;
  /** Active provider + whether we fell back from a GPU EP. */
  readonly runtime: { provider: WhisperProvider; fellBack: boolean };
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decode(stream: SherpaOfflineStream): void;
  getResult(stream: SherpaOfflineStream): { text: string } | string;
  free(): void;
}

interface SherpaOfflineStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void;
  free(): void;
}

interface SherpaModule {
  createOfflineRecognizer: (config: unknown) => SherpaOfflineRecognizer;
}

/** The model half of the sherpa-onnx config: Whisper's encoder/decoder, or
 *  a NeMo transducer's (Parakeet) encoder/decoder/joiner. */
function modelFields(paths: WhisperModelPaths, language: string): Record<string, unknown> {
  if (paths.kind === "nemo_transducer") {
    return {
      transducer: { encoder: paths.encoder, decoder: paths.decoder, joiner: paths.joiner },
      modelType: "nemo_transducer",
    };
  }
  return {
    whisper: {
      encoder: paths.encoder,
      decoder: paths.decoder,
      language,
      task: "transcribe",
      tailPaddings: 2000,
      enableTokenTimestamps: 0,
      enableSegmentTimestamps: 0,
    },
    modelType: "whisper",
  };
}

/** The recognizer config both sherpa-onnx builds take. `numThreads` must be 1
 *  on the WASM build (no SharedArrayBuffer/pthread support: more throws an
 *  Emscripten exception pointer at init); the native addon file transcription
 *  runs on (tools/transcription-job-child.ts) uses several. `language` ""
 *  has a multilingual Whisper detect it for each piece of audio. */
export function buildConfig(paths: WhisperModelPaths, provider: WhisperProvider, numThreads = 1, language = "en"): unknown {
  return {
    modelConfig: {
      ...modelFields(paths, language),
      tokens: paths.tokens,
      numThreads,
      provider,
      debug: 0,
    },
    decodingMethod: "greedy_search",
    maxActivePaths: 4,
  };
}

interface BuiltRecognizer {
  recognizer: SherpaOfflineRecognizer;
  activeProvider: WhisperProvider;
  fellBack: boolean;
}

function buildRecognizer(paths: WhisperModelPaths, requested: WhisperProvider, language?: string): BuiltRecognizer {
  const sherpa = requireCJS("sherpa-onnx") as SherpaModule;
  try {
    return { recognizer: sherpa.createOfflineRecognizer(buildConfig(paths, requested, 1, language)), activeProvider: requested, fellBack: false };
  } catch (e) {
    // GPU EP can fail at init (CUDA libs missing, DML kernel coverage gaps,
    // unsupported provider in this sherpa-onnx build). Fall back to CPU
    // once — the user still gets transcripts even on a misconfigured GPU
    // setup. CPU init failures bubble up untouched.
    if (requested === "cpu") {
      throw new Error(`sherpa-onnx ${paths.variant} init failed: ${(e as Error).message}`);
    }
    if (process.env.LAX_VOICE_DEBUG) {
      console.warn(
        `[whisper] ${requested} init failed (${(e as Error).message}); falling back to cpu`,
      );
    }
    try {
      return { recognizer: sherpa.createOfflineRecognizer(buildConfig(paths, "cpu", 1, language)), activeProvider: "cpu", fellBack: true };
    } catch (e2) {
      throw new Error(`sherpa-onnx ${paths.variant} init failed: ${(e2 as Error).message}`);
    }
  }
}

export function createWhisperTranscriber(
  paths: WhisperModelPaths,
  opts: WhisperTranscriberOptions = {},
): WhisperTranscriber {
  const requested = resolveWhisperProvider(opts);
  // Held between calls while voice is kept ready (warm-engines.ts). Calls at
  // the same time share it: each decode makes its own stream.
  const lease = leaseEngineSync(
    `stt-final|${paths.variant}|${paths.encoder}|${requested}|${opts.language ?? "en"}`,
    () => buildRecognizer(paths, requested, opts.language),
    (r) => { try { r.recognizer.free(); } catch {} },
  );
  const { recognizer, activeProvider, fellBack } = lease.value;

  let closed = false;
  // Serialize jobs — running two decodes concurrently corrupts the
  // internal wasm state because they share one Module.
  let jobChain: Promise<void> = Promise.resolve();

  return {
    transcribe(pcm: Int16Array): Promise<string> {
      if (closed) return Promise.resolve("");

      const job = jobChain.then(async () => {
        if (closed) return "";
        // Int16 → Float32 normalized to [-1, 1]
        const samples = new Float32Array(pcm.length);
        for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i] / 0x8000;

        let stream: SherpaOfflineStream | null = null;
        try {
          stream = recognizer.createStream();
          stream.acceptWaveform(16000, samples);
          recognizer.decode(stream);
          const r = recognizer.getResult(stream);
          const text = typeof r === "string" ? r : (r?.text || "");
          return text.trim();
        } finally {
          try { stream?.free(); } catch {}
        }
      });

      jobChain = job.then(() => undefined, () => undefined);
      return job;
    },

    close() {
      if (closed) return;
      closed = true;
      lease.release();
    },

    get runtime() { return { provider: activeProvider, fellBack }; },
  };
}
