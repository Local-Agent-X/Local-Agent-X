// Streaming ASR model fetcher.
//
// Sherpa-ONNX needs a set of ONNX files (encoder/decoder/joiner) + tokens to
// run streaming transducer inference. The ~50MB bundle is downloaded on first
// use to ~/.lax/models/stt/ and reused. Progress is reported via an
// optional onProgress callback so the UI can render "downloading STT model"
// states instead of a cold silence.
//
// Model choice: Zipformer2 English streaming (~50MB quantized int8). Works
// on CPU, low latency, good accuracy for a personal assistant. Switch by
// changing MODEL_ID below — other options live at huggingface.co/csukuangfj.

import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { isLocalOnlyMode, LOCAL_ONLY_BLOCK_MESSAGE } from "../local-only-policy.js";
import { SharedDownloads, downloadModelFile, remoteFileSize } from "./model-download.js";

const modelDirNow = (): string => join(getLaxDir(), "models", "stt");

// Zipformer2 streaming English, int8 quantized (~70MB total). Released by
// k2-fsa; Apache-2.0 code + CC0 tokens. The 2023-02-17 "20M" model we
// previously used is zipformer1 format and is incompatible with newer
// sherpa-onnx runtimes that expect zipformer2 metadata keys like
// query_head_dims.
const MODEL_ID = "sherpa-onnx-streaming-zipformer-en-2023-06-26";
const MODEL_BASE = `https://huggingface.co/csukuangfj/${MODEL_ID}/resolve/main`;

interface ModelFile {
  name: string;
  url: string;
  minBytes: number; // sanity-check minimum size to detect truncated downloads
}

// Actual sizes at rest for the 2023-06-26 streaming zipformer2 model:
//   encoder int8  ~71MB, decoder ~2MB, joiner int8 ~260KB, tokens ~5KB
// Sanity-check thresholds are set to reject clearly-truncated files only.
// A truly corrupt ONNX file will also fail at sherpa-onnx load time.
const MODEL_FILES: ModelFile[] = [
  { name: "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx", url: `${MODEL_BASE}/encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx`, minBytes: 1_000_000 },
  { name: "decoder-epoch-99-avg-1-chunk-16-left-128.onnx", url: `${MODEL_BASE}/decoder-epoch-99-avg-1-chunk-16-left-128.onnx`, minBytes: 100_000 },
  { name: "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx", url: `${MODEL_BASE}/joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx`, minBytes: 10_000 },
  { name: "tokens.txt", url: `${MODEL_BASE}/tokens.txt`, minBytes: 500 },
];

export interface ModelPaths {
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  modelDir: string;
}

export function getModelPaths(): ModelPaths {
  const dir = join(modelDirNow(), MODEL_ID);
  return {
    modelDir: dir,
    encoder: join(dir, "encoder-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
    decoder: join(dir, "decoder-epoch-99-avg-1-chunk-16-left-128.onnx"),
    joiner: join(dir, "joiner-epoch-99-avg-1-chunk-16-left-128.int8.onnx"),
    tokens: join(dir, "tokens.txt"),
  };
}

export function modelExists(): boolean {
  const p = getModelPaths();
  if (!existsSync(p.encoder) || !existsSync(p.decoder) || !existsSync(p.joiner) || !existsSync(p.tokens)) return false;
  // Size sanity — an interrupted download can leave a truncated file
  for (const f of MODEL_FILES) {
    const full = join(p.modelDir, f.name);
    try {
      if (statSync(full).size < f.minBytes) return false;
    } catch { return false; }
  }
  return true;
}

export interface FetchProgress {
  file: string;
  fileIndex: number;
  fileCount: number;
  bytesDownloaded: number;
  bytesTotal: number;
  overallPct: number;
}

const inFlight = new SharedDownloads<ModelPaths, FetchProgress>();

/**
 * Download all model files if not already present. Idempotent — if every
 * file exists at the expected min-size, returns immediately without touching
 * the network. On partial failure, cleans up the half-written file before
 * throwing so the next call retries from scratch. A call during a download
 * joins it.
 */
export async function ensureModelDownloaded(
  onProgress?: (p: FetchProgress) => void,
  signal?: AbortSignal,
): Promise<ModelPaths> {
  if (modelExists()) return getModelPaths();
  if (isLocalOnlyMode()) throw new Error(LOCAL_ONLY_BLOCK_MESSAGE);
  return inFlight.join(MODEL_ID, downloadModel, onProgress, signal);
}

async function downloadModel(onProgress: (p: FetchProgress) => void, signal: AbortSignal): Promise<ModelPaths> {
  const paths = getModelPaths();
  mkdirSync(paths.modelDir, { recursive: true });

  let overallDownloaded = 0;
  let overallTotal = 0;

  // First pass: HEAD every file to get total bytes for the progress bar
  for (const f of MODEL_FILES) {
    overallTotal += await remoteFileSize(f.url, signal) || f.minBytes * 2; // rough estimate if server doesn't expose size
  }

  for (let i = 0; i < MODEL_FILES.length; i++) {
    const f = MODEL_FILES[i];
    const outPath = join(paths.modelDir, f.name);
    try {
      await downloadModelFile({
        url: f.url,
        path: outPath,
        signal,
        onBytes: (written, fileBytes) => onProgress({
          file: f.name,
          fileIndex: i,
          fileCount: MODEL_FILES.length,
          bytesDownloaded: written,
          bytesTotal: fileBytes || f.minBytes * 2,
          overallPct: Math.min(100, ((overallDownloaded + written) / overallTotal) * 100),
        }),
      });
      overallDownloaded += statSync(outPath).size;
    } catch (e) {
      throw new Error(`STT model download failed for ${f.name}: ${(e as Error).message}`);
    }
  }

  if (!modelExists()) {
    throw new Error("STT model download completed but sanity-check failed — files may be truncated");
  }
  return paths;
}
