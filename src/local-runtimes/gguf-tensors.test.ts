import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fileReadTensorRanges } from "./gguf-tensors.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n: number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);

/** A GGUF header and tensor index with the given key/values and tensors (no weights). */
function gguf(kv: Buffer[], tensors: Array<{ name: string; dims: number[]; type: number; offset: number }>, alignment?: number): string {
  const kvs = [...kv, ...(alignment ? [Buffer.concat([str("general.alignment"), u32(4), u32(alignment)])] : [])];
  const parts = [u32(0x46554747), u32(3), u64(tensors.length), u64(kvs.length), ...kvs];
  for (const t of tensors) parts.push(str(t.name), u32(t.dims.length), ...t.dims.map(u64), u32(t.type), u64(t.offset));
  const dir = mkdtempSync(join(tmpdir(), "gguf-"));
  dirs.push(dir);
  const file = join(dir, "m.gguf");
  writeFileSync(file, Buffer.concat(parts));
  return file;
}

// Values of each kind the reader must step over: a string, an array of
// strings (the tokenizer's vocabulary), and scalars.
const KV = [
  Buffer.concat([str("general.architecture"), u32(8), str("qwen4exp")]),
  Buffer.concat([str("tokenizer.ggml.tokens"), u32(9), u32(8), u64(2), str("a"), str("bb")]),
  Buffer.concat([str("qwen4exp.block_count"), u32(4), u32(41)]),
  Buffer.concat([str("rope.freq"), u32(6), Buffer.alloc(4)]),
];

describe("fileReadTensorRanges", () => {
  it("finds the per-layer embedding table's bytes after the aligned index", () => {
    // Q5_0 (type 6): 32 elements in 22 bytes. [128, 1024] = 4096 blocks = 90,112 bytes.
    const file = gguf(KV, [
      { name: "token_embd.weight", dims: [128, 64], type: 0, offset: 0 },
      { name: "per_layer_token_embd.weight", dims: [128, 1024], type: 6, offset: 32_768 },
    ]);
    const [range, ...rest] = fileReadTensorRanges(file);
    expect(rest).toEqual([]);
    expect(range.name).toBe("per_layer_token_embd.weight");
    expect(range.bytes).toBe(90_112);
    expect(range.start % 32).toBe(0);
    expect(range.start).toBeGreaterThan(32_768);
  });

  it("uses the file's own alignment", () => {
    const file = gguf([], [{ name: "per_layer_token_embd.weight", dims: [32], type: 6, offset: 0 }], 4096);
    expect(fileReadTensorRanges(file)[0].start).toBe(4096);
  });

  it("is empty for a model with no table read from the file", () => {
    const file = gguf(KV, [{ name: "token_embd.weight", dims: [128, 64], type: 0, offset: 0 }]);
    expect(fileReadTensorRanges(file)).toEqual([]);
  });

  it("refuses a file that is not GGUF", () => {
    const dir = mkdtempSync(join(tmpdir(), "gguf-"));
    dirs.push(dir);
    writeFileSync(join(dir, "x.bin"), Buffer.alloc(64));
    expect(() => fileReadTensorRanges(join(dir, "x.bin"))).toThrow(/not a GGUF file/);
  });
});
