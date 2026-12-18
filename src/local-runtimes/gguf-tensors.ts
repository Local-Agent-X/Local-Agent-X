/**
 * Where a GGUF model file keeps the tensors llama.cpp reads from the file as
 * it runs, rather than copying into VRAM or RAM at load.
 *
 * llama.cpp leaves some input tables in the file and reads rows on demand
 * ("tensor per_layer_token_embd.weight (size = 13428 MiB) lazy read enabled"
 * in the runtime's log for qwen4:35b-a3b). Those rows are only as fast as the
 * OS file cache: with the pages cached qwen4 read prompts at 6,000+ tokens/s,
 * with them pushed out by other programs at 24-375 and wrote at 8.6
 * (2026-12-17). table-lock.ts keeps such a table in RAM; this finds its bytes.
 *
 * Reads only the header and tensor index (gguf.md), never the weights.
 */
import { closeSync, openSync, readSync } from "node:fs";

/** Tensors llama.cpp reads from the file during inference (its "lazy read"). */
export const FILE_READ_TENSORS: ReadonlySet<string> = new Set(["per_layer_token_embd.weight"]);

export interface TensorRange { name: string; start: number; bytes: number }

// GGUF value types: byte width of each fixed-size scalar (8 = string, 9 = array).
const SCALAR: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
// ggml tensor types: [elements per block, bytes per block], for the types a
// model's large tables use. A tensor of another type is not reported.
const GGML: Record<number, [number, number]> = {
  0: [1, 4], 1: [1, 2], 2: [32, 18], 3: [32, 20], 6: [32, 22], 7: [32, 24], 8: [32, 34],
  10: [256, 84], 11: [256, 110], 12: [256, 144], 13: [256, 176], 14: [256, 210], 30: [1, 2],
};
const GGUF_MAGIC = 0x46554747;

function reader(fd: number) {
  let pos = 0;
  const take = (n: number): Buffer => { const b = Buffer.alloc(n); readSync(fd, b, 0, n, pos); pos += n; return b; };
  const u32 = () => take(4).readUInt32LE(0);
  const u64 = () => Number(take(8).readBigUInt64LE(0));
  const str = () => take(u64()).toString("utf8");
  const skipValue = (type: number): void => {
    if (type === 8) { const n = u64(); pos += n; return; }
    if (type === 9) { const inner = u32(); const n = u64(); for (let i = 0; i < n; i++) skipValue(inner); return; }
    const width = SCALAR[type];
    if (width === undefined) throw new Error(`unknown GGUF value type ${type}`);
    pos += width;
  };
  return { u32, u64, str, skipValue, at: () => pos };
}

/** The byte ranges of the file-read tensors in a GGUF file; [] for a model
 *  with none. Throws for a file that is not GGUF. */
export function fileReadTensorRanges(path: string): TensorRange[] {
  const fd = openSync(path, "r");
  try {
    const r = reader(fd);
    if (r.u32() !== GGUF_MAGIC) throw new Error(`${path} is not a GGUF file`);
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
    const tensors: Array<{ name: string; elements: number; type: number; offset: number }> = [];
    for (let i = 0; i < tensorCount; i++) {
      const name = r.str();
      const dims = r.u32();
      let elements = 1;
      for (let d = 0; d < dims; d++) elements *= r.u64();
      tensors.push({ name, elements, type: r.u32(), offset: r.u64() });
    }
    const dataStart = Math.ceil(r.at() / alignment) * alignment;
    return tensors.filter((t) => FILE_READ_TENSORS.has(t.name) && GGML[t.type]).map((t) => {
      const [perBlock, blockBytes] = GGML[t.type];
      return { name: t.name, start: dataStart + t.offset, bytes: Math.ceil(t.elements / perBlock) * blockBytes };
    });
  } finally {
    closeSync(fd);
  }
}
