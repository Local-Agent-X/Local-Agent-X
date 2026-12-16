// "Keep voice ready": the voice models stay loaded between calls, so opening
// voice is instant instead of a 3-7 s wait while they load.
//
// Measured 2026-12-10: the Python sidecar loaded its listening model for every
// call (6-7 s on an RTX 5090; a second call within ten minutes was ready in
// 60 ms), and the in-process voices (Kokoro, Edge) rebuilt Kokoro, Parakeet
// and the live-caption model each call (2.5-7 s on CPU).
//
// The `voiceKeepReady` setting turns it on or off. Unset, it is on when the
// memory the models would sit in has room to spare: GPU memory when the voice
// runs on a GPU, system memory when it runs on the CPU. A machine with a small
// GPU keeps that memory for its chat model.
//
// Owns: the decision, applying it to warm-engines.ts (in-process voices) and
// to the sidecar (POST /stt/keep), and loading the in-process models ahead of
// the first call. Not owned: how each engine is held (warm-engines.ts, and
// _set_keep_stt in python/voice/server.py).
import { totalmem } from "node:os";
import { createLogger } from "../logger.js";
import { readGpuMemory } from "../local-runtimes/gpu-memory.js";
import { loadSettings, onSettingsSaved } from "../settings.js";
import { resolveVoiceSettings, type ResolvedVoiceSettings } from "./voice-session/settings.js";
import type { SecretLookup } from "./voice-session/types.js";
import { keepEnginesReady, setKeepEnginesReady } from "./warm-engines.js";

const logger = createLogger("voice.keep-ready");

const GIB = 1024 ** 3;
/** Auto turns it on with at least this much GPU memory when the voice runs on
 *  the GPU. The sidecar's listening model holds about 1-1.5 GB; under 12 GB
 *  that is a real share of what a local chat model could use. */
export const KEEP_READY_MIN_GPU_BYTES = 12 * GIB;
/** Auto turns it on with at least this much system memory when the voice runs
 *  on the CPU: Kokoro, Parakeet and the live-caption model hold about 1 GB. */
export const KEEP_READY_MIN_RAM_BYTES = 16 * GIB;

export interface KeepReadyHardware {
  /** Total GPU memory, or null where it cannot be measured (no NVIDIA GPU). */
  gpuBytes: number | null;
  ramBytes: number;
}

export interface KeepReadyDecision {
  on: boolean;
  /** True when no one set it: the hardware decided. */
  auto: boolean;
  /** Where the held models sit. */
  holds: "gpu" | "ram";
  reason: string;
}

const GPU_DEVICES = new Set(["cuda", "dml", "webgpu", "coreml"]);

/** Whether this voice holds its models in GPU memory. The sidecar runs its
 *  listening model on CUDA when there is an NVIDIA GPU; the in-process voices
 *  run on the CPU unless their device setting names a GPU. */
export function voiceHoldsGpu(s: ResolvedVoiceSettings, gpuBytes: number | null): boolean {
  if (s.engine === "python") return gpuBytes !== null;
  return GPU_DEVICES.has(String(s.tier4Device ?? "")) || GPU_DEVICES.has(String(s.whisperDevice ?? ""));
}

export function decideKeepReady(setting: unknown, s: ResolvedVoiceSettings, hw: KeepReadyHardware): KeepReadyDecision {
  const holds = voiceHoldsGpu(s, hw.gpuBytes) ? "gpu" : "ram";
  if (typeof setting === "boolean") {
    return { on: setting, auto: false, holds, reason: setting ? "turned on" : "turned off" };
  }
  const gb = (n: number) => `${Math.round(n / GIB)} GB`;
  if (holds === "gpu") {
    const bytes = hw.gpuBytes ?? 0;
    const on = bytes >= KEEP_READY_MIN_GPU_BYTES;
    return { on, auto: true, holds, reason: `${gb(bytes)} of GPU memory (${on ? "room to spare" : `under ${gb(KEEP_READY_MIN_GPU_BYTES)}`})` };
  }
  const on = hw.ramBytes >= KEEP_READY_MIN_RAM_BYTES;
  return { on, auto: true, holds, reason: `${gb(hw.ramBytes)} of memory (${on ? "room to spare" : `under ${gb(KEEP_READY_MIN_RAM_BYTES)}`})` };
}

export interface KeepReadyDeps {
  setting: () => unknown;
  voiceSettings: () => ResolvedVoiceSettings;
  hardware: () => Promise<KeepReadyHardware>;
  tellSidecar: (keep: boolean) => Promise<boolean>;
  prewarm: (s: ResolvedVoiceSettings) => Promise<void>;
}

const SIDECAR_PORT = parseInt(process.env.LAX_VOICE_PORT || "7008", 10);
/** Loading the listening model takes seconds; the sidecar answers when done. */
const SIDECAR_KEEP_TIMEOUT_MS = 60_000;

/** Tells a running sidecar to hold (or free) its listening model. False when
 *  none answers: it learns the setting from its next call's init instead. */
export async function tellSidecarKeep(keep: boolean, port = SIDECAR_PORT): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/stt/keep`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keep }),
      signal: AbortSignal.timeout(SIDECAR_KEEP_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

let gpuProbe: Promise<number | null> | null = null;
/** The calls' own secrets lookup (voice-ws.ts), so a cloud listening provider
 *  is set up ahead of a call exactly as the call would set it up. */
let secretLookup: SecretLookup = () => "";

const defaultDeps: KeepReadyDeps = {
  setting: () => loadSettings().voiceKeepReady,
  voiceSettings: resolveVoiceSettings,
  hardware: async () => {
    // The GPU does not change while the app runs: probe it once.
    gpuProbe ??= readGpuMemory().then((g) => g?.totalBytes ?? null, () => null);
    return { gpuBytes: await gpuProbe, ramBytes: totalmem() };
  },
  tellSidecar: (keep) => tellSidecarKeep(keep),
  prewarm: async (s) => {
    const { prewarmInProcessVoice } = await import("./keep-ready-prewarm.js");
    await prewarmInProcessVoice(s, secretLookup);
  },
};

/** What "keep voice ready" is for the voice the user has now, and why,
 *  without changing anything (the Settings switch shows it). */
export async function describeKeepVoiceReady(deps: KeepReadyDeps = defaultDeps): Promise<KeepReadyDecision> {
  return decideKeepReady(deps.setting(), deps.voiceSettings(), await deps.hardware());
}

let sidecarKept = false;

/** Whether the sidecar should hold its listening model: sent with every
 *  call's init (gpu-bridge.ts), so a sidecar started outside the app learns it. */
export function keepSidecarReady(): boolean {
  return sidecarKept;
}

/** Decides and applies "keep voice ready" for the voice the user has now.
 *  Only the voice in use holds models: switching between the sidecar and an
 *  in-process voice frees the one left behind. */
export async function applyKeepVoiceReady(deps: KeepReadyDeps = defaultDeps): Promise<KeepReadyDecision> {
  const s = deps.voiceSettings();
  const decision = decideKeepReady(deps.setting(), s, await deps.hardware());
  const viaSidecar = s.engine === "python";
  const was = keepEnginesReady() || sidecarKept;
  const heldSidecar = sidecarKept;
  setKeepEnginesReady(decision.on && !viaSidecar);
  sidecarKept = decision.on && viaSidecar;
  if (decision.on !== was) logger.info(`[keep-ready] ${decision.on ? "on" : "off"}: ${decision.reason}`);
  // The sidecar is one process on a fixed port, shared by every server on the
  // machine. Freeing it is for the server that held it, or for the user's own
  // "off": a second server (an isolated boot check, an eval) whose voice is not
  // the sidecar used to tell it to free the app's listening model, and the
  // next call waited 4.5 s for it to load again (2026-12-16).
  const release = heldSidecar || (!decision.auto && viaSidecar);
  const told = sidecarKept || release ? await deps.tellSidecar(sidecarKept) : true;
  if (!told && sidecarKept) logger.info("[keep-ready] voice sidecar not running; it is told at its next call");
  if (decision.on && !viaSidecar && s.mode !== "realtime") {
    await deps.prewarm(s).catch((e: Error) => logger.warn(`[keep-ready] loading voice ahead of a call failed: ${e.message}`));
  }
  return decision;
}

/** The settings that change which voice models a call loads, or whether to
 *  keep them. */
const WATCHED = [
  "voiceKeepReady", "voiceEngine", "voiceMode", "voiceTier4Provider", "voiceSttProvider",
  "voiceTier4Device", "voiceTier4Dtype", "voiceWhisperModel", "voiceWhisperDevice",
] as const;

let started = false;

/** At boot (after the sidecars the user starts with the app are up), and again
 *  whenever a voice setting changes. */
export function startKeepVoiceReady(getSecret: SecretLookup, deps: KeepReadyDeps = defaultDeps): void {
  if (started) return;
  started = true;
  secretLookup = getSecret;
  const apply = () => { void applyKeepVoiceReady(deps).catch((e: Error) => logger.warn(`[keep-ready] ${e.message}`)); };
  apply();
  // Lite, which holds the sidecar's listening model, came up after boot (its
  // Start button, or starting with the app): load the model now.
  void import("../routes/bridges/voice-setup/process-control.js")
    .then(({ onSidecarUp }) => onSidecarUp((tierId) => { if (tierId === "lite") apply(); }))
    .catch((e: Error) => logger.warn(`[keep-ready] ${e.message}`));
  onSettingsSaved((next, prev) => {
    if (WATCHED.some((k) => JSON.stringify(next[k]) !== JSON.stringify(prev[k]))) apply();
  });
}
