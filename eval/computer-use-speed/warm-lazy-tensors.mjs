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

/** Tensors llama.cpp leaves in the file rather than the GPU or a RAM copy. */
const LAZY_TENSORS = new Set(["per_layer_token_embd.weight"]);

// GGUF value types (gguf.md): byte width of each fixed-size scalar.
const SCALAR = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
// ggml tensor types: [block elements, block bytes], for the types a model's
// big tables use. An unknown type ends the scan for that tensor.
const GGML = { 0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34], 10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210], 30: [1, 2] };

function reader(fd) {
  let pos = 0;
  const buf = Buffer.alloc(1 << 20);
  const take = (n) => { const b = n <= buf.length ? buf.subarray(0, n) : Buffer.alloc(n); readSync(fd, b, 0, n, pos); pos += n; return b; };
  const u32 = () => take(4).readUInt32LE(0);
  const u64 = () => Number(take(8).readBigUInt64LE(0));
  const str = () => take(u64()).toString("utf8");
  const skipValue = (type) => {
    // Read the length first: `pos += u64()` would add it to the pos from before
    // the length was read.
    if (type === 8) { const n = u64(); pos += n; return; }
    if (type === 9) { const inner = u32(); const n = u64(); for (let i = 0; i < n; i++) skipValue(inner); return; }
    pos += SCALAR[type];
  };
  return { u32, u64, str, skipValue, get pos() { return pos; } };
}

/** The byte ranges of the lazy tensors in a GGUF file. */
export function lazyTensorRanges(path) {
  const fd = openSync(path, "r");
  try {
    const r = reader(fd);
    if (r.u32() !== 0x46554747) throw new Error(`${path} is not a GGUF file`);
    r.u32(); // version
    const tensorCount = r.u64();
    const kvCount = r.u64();
    let alignment = 32;
    for (let i = 0; i < kvCount; i++) {
      const key = r.str();
      const type = r.u32();
      if (key === "general.alignment" && type === 4) { alignment = r.u32(); continue; }
      r.skipValue(type);
    }
    const tensors = [];
    for (let i = 0; i < tensorCount; i++) {
      const name = r.str();
      const dims = r.u32();
      let elements = 1;
      for (let d = 0; d < dims; d++) elements *= r.u64();
      const type = r.u32();
      const offset = r.u64();
      tensors.push({ name, elements, type, offset });
    }
    const dataStart = Math.ceil(r.pos / alignment) * alignment;
    return tensors.filter((t) => LAZY_TENSORS.has(t.name) && GGML[t.type]).map((t) => {
      const [perBlock, blockBytes] = GGML[t.type];
      return { name: t.name, start: dataStart + t.offset, bytes: Math.ceil(t.elements / perBlock) * blockBytes };
    });
  } finally { closeSync(fd); }
}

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
