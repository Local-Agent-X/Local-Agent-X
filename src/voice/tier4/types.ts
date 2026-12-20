// Tier 4 voice types — shared across the kokoro / chatterbox modules.
//
// Tier 4 = native Node TTS (no Python sidecar). Default engine is Kokoro-82M
// quantized (q4f16) running through @huggingface/transformers + onnxruntime-node.
// On Windows that resolves to the DirectML EP, on Linux/macOS to CPU.

export type Tier4Dtype = "fp32" | "fp16" | "q8" | "q4" | "q4f16";
export type Tier4Device = "cpu" | "wasm" | "webgpu" | "dml" | "cuda" | "auto";

export interface Tier4Config {
  modelId?: string;
  dtype?: Tier4Dtype;
  device?: Tier4Device;
  voice?: string;
  speed?: number;
  cacheDir?: string;
}

export const TIER4_DEFAULTS: Required<Omit<Tier4Config, "cacheDir">> = {
  modelId: "onnx-community/Kokoro-82M-v1.0-ONNX",
  // q8 + cpu is the safest combo across hardware. q4f16 + DML threw a
  // ConvTranspose "parameter is incorrect" error on a real session even
  // though the smoke-test path passed, so the default needs to be the
  // proven-safe combo. Users can opt back into DML via LAX_VOICE_TIER4_DEVICE=dml
  // once the failure mode is understood and a fallback handler exists.
  dtype: "q8",
  device: "cpu",
  voice: "am_michael",
  speed: 1.05,
};

export const TIER4_SAMPLE_RATE = 24000;

export interface Tier4Callbacks {
  onAudio?: (pcm: Int16Array, sampleRate: number) => void;
  onSentenceEnd?: (text: string) => void;
  onIdle?: () => void;
  onError?: (err: Error) => void;
}

export interface Tier4StreamingTTS {
  /** Say `text`; `opts.voice` says it in another voice than the session's, where the
   *  adapter picks voice per utterance (kokoro). Others say it in their own voice. */
  speak(text: string, opts?: { voice?: string }): void;
  readonly sampleRate: number;
  readonly voice: string;
  /** Active engine binding. fellBack=true means a GPU EP was requested
   *  but bind failed, so device/dtype show the cpu+q8 fallback. Used by
   *  voice-session to surface engine state in voice_ready. */
  readonly runtime: { device: Tier4Device; dtype: Tier4Dtype; fellBack: boolean };
  cancel(): void;
  close(): void;
  /** Optional live voice swap. Adapters that hold a single TTS connection
   *  per-session (edge-tts) implement this so a chat-bar voice change
   *  takes effect on the next `speak()` instead of needing a full session
   *  restart. Adapters that pick voice per-utterance (kokoro) can omit. */
  setVoice?(voice: string): Promise<void>;
}

export interface Tier4DiagSnapshot {
  modelId: string;
  dtype: Tier4Dtype;
  device: Tier4Device;
  loadMs: number;
  firstAudioMs: number | null;
  totalSentences: number;
  cancelledSentences: number;
  /** True if the engine was asked for a GPU EP (DML/CUDA/WebGPU) that failed
   *  to bind and got transparently fallen back to cpu+q8. */
  fellBack: boolean;
}
