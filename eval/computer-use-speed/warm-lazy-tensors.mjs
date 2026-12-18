// Read the tensors a local model leaves in its file (llama.cpp's "lazy read")
// into the operating system's file cache before a task.
//
// qwen4 keeps its 13.4 GB per_layer_token_embd table in the GGUF file and reads
// rows from it as it goes. With the file's pages in Windows' cache it read
// prompts at 6,000+ tokens/s; in a desktop run, with other processes having
// pushed them out, at 95-375, and wrote at 8.6 (2026-12-17). This reads just
// that table's byte range, once, so a run can show whether a warm cache
// removes the slow rounds. Rig-only: it decides nothing in the product.
import { closeSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The table finder is the product's own (src/local-runtimes/gguf-tensors.ts).
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { fileReadTensorRanges } = await import(pathToFileURL(join(repoRoot, "src", "local-runtimes", "gguf-tensors.ts")).href);

/** The byte ranges of the tensors a local model leaves in its file. */
export const lazyTensorRanges = (path) => fileReadTensorRanges(path);

/** Read each range once, in large sequential chunks, so the OS caches it. */
export function warmRanges(path, ranges) {
  const fd = openSync(path, "r");
  const chunk = Buffer.alloc(16 << 20);
  const t0 = Date.now();
  let total = 0;
  try {
    for (const { start, bytes } of ranges) {
      for (let done = 0; done < bytes;) {
        const n = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - done), start + done);
        if (n <= 0) break;
        done += n; total += n;
      }
    }
  } finally { closeSync(fd); }
  return { bytes: total, ms: Date.now() - t0 };
}

/** The model's blob files, from Ollama's /api/show modelfile FROM lines. */
export async function modelBlobs(model, base = "http://127.0.0.1:11434") {
  const r = await fetch(`${base}/api/show`, { method: "POST", body: JSON.stringify({ model }) });
  const j = await r.json();
  return String(j.modelfile ?? "").split(/\r?\n/).filter((l) => l.startsWith("FROM ")).map((l) => l.slice(5).trim());
}
