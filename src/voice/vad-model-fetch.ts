// Silero VAD model fetcher.
//
// Downloads the single silero_vad.onnx file (~1.8MB) on first use. Used by
// vad-stream.ts to do fast voice-activity detection — primary endpoint
// signal (fires ~500ms after last speech) plus barge-in trigger when the
// user talks over the agent.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { isLocalOnlyMode, LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";
import { SharedDownloads, downloadModelFile } from "./model-download.js";

const modelDirNow = (): string => join(getLaxDir(), "models", "vad");
const MODEL_NAME = "silero_vad.onnx";
const MODEL_URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx";
// k2-fsa ships the int8-quantized Silero (~630KB, vs the stock 1.85MB
// float32 model on silero-vad GitHub). Threshold rejects clearly
// truncated downloads while accepting the quantized real file.
const MIN_BYTES = 400_000;

export interface VadModelPaths {
  model: string;
  modelDir: string;
}

export function getVadModelPaths(): VadModelPaths {
  return { modelDir: modelDirNow(), model: join(modelDirNow(), MODEL_NAME) };
}

export function vadModelExists(): boolean {
  const p = getVadModelPaths();
  try {
    if (!existsSync(p.model)) return false;
    return statSync(p.model).size >= MIN_BYTES;
  } catch { return false; }
}

export interface VadFetchProgress {
  overallPct: number;
  bytesDownloaded: number;
  bytesTotal: number;
}

const inFlight = new SharedDownloads<VadModelPaths, VadFetchProgress>();

export async function ensureVadModelDownloaded(
  onProgress?: (p: VadFetchProgress) => void,
  signal?: AbortSignal,
): Promise<VadModelPaths> {
  if (vadModelExists()) return getVadModelPaths();
  if (isLocalOnlyMode()) throw new Error(LOCAL_ONLY_BLOCK_MESSAGE);
  return inFlight.join(MODEL_NAME, downloadModel, onProgress, signal);
}

async function downloadModel(onProgress: (p: VadFetchProgress) => void, signal: AbortSignal): Promise<VadModelPaths> {
  const paths = getVadModelPaths();
  mkdirSync(paths.modelDir, { recursive: true });

  try {
    await downloadModelFile({
      url: MODEL_URL,
      path: paths.model,
      signal,
      shortfall: "truncated",
      noBody: "No body",
      onBytes: (written, fileBytes) => {
        const total = fileBytes || MIN_BYTES * 2;
        onProgress({ bytesDownloaded: written, bytesTotal: total, overallPct: Math.min(100, (written / total) * 100) });
      },
    });
  } catch (e) {
    throw new Error(`VAD model download failed: ${(e as Error).message}`);
  }

  if (!vadModelExists()) {
    throw new Error("VAD model download completed but sanity-check failed");
  }
  return paths;
}
