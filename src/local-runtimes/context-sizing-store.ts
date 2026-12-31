/**
 * Persisted context-sizing decisions, one per (runtime root, model), in the
 * LAX data dir. A decision is reused only while its fingerprint — model
 * digest, runtime version, GPU name + VRAM, the background models it left
 * room for, KV cache type — still matches; any change re-decides. The
 * verification outcome rides on the record, so a size that spilled once is
 * never tried again on the same hardware. Same write discipline as
 * certification-store.ts: bounded, atomic rename, a bad file reads as empty.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { getLaxDir } from "../lax-data-dir.js";

const MAX_ENTRIES = 64;
const MAX_STORE_BYTES = 128 * 1024;
const nullableInt = z.number().int().nonnegative().nullable();

export const SizingRecordSchema = z.object({
  key: z.string().min(1),
  fingerprint: z.string().min(1),
  numCtx: z.number().int().positive().nullable(),
  reason: z.enum([
    "declared_fits", "fits_gpu", "native_max_fits", "remote_runtime", "gpu_unknown", "model_info_incomplete",
    "native_below_floor", "gpu_too_small", "sized_with_ram", "spilled_at_floor",
  ]),
  nativeMax: nullableInt,
  weightsBytes: nullableInt,
  kvBytesPerToken: nullableInt,
  /** What the KV cache holds at any context (KvCacheCost.fixedBytes); absent
   *  on records from before sliding-window layers were told apart. */
  kvFixedBytes: z.number().int().nonnegative().optional(),
  headroomBytes: z.number().int().nonnegative(),
  budgetBytes: z.number().int().nullable(),
  estimatedBytes: nullableInt,
  gpu: z.object({
    name: z.string(),
    totalBytes: z.number().int().positive(),
    source: z.enum(["measured", "estimated"]),
  }).strict().nullable(),
  verification: z.enum(["pending", "verified", "stepped_down"]),
  decidedAt: z.string(),
  verifiedAt: z.string().optional(),
  /** The fastest decode a fully resident reply has shown at this decision,
   *  tokens/s scaled to an empty prompt: the yardstick for paging no spill
   *  reports (context-sizing-adapt.ts). */
  healthyDecodeTokPerSec: z.number().positive().optional(),
  /** A size measured not to stay on the card, with the memory measured then,
   *  and the size run instead; there while that step-down stands
   *  (context-sizing-others.ts). Absent on a decision that has held, and on
   *  every record from before this was kept. */
  didNotHold: z.object({
    numCtx: z.number().int().positive(),
    /** How much of the model was outside VRAM. */
    missingBytes: z.number().int().nonnegative(),
    /** What the programs beside the model held. */
    othersBytes: z.number().int().nonnegative(),
    ranAt: z.number().int().positive(),
    /** The decided size comes back only with the others at or under this;
     *  negative when it does not fit even with nothing else on the card. */
    returnWhenOthersAtMost: z.number().int(),
    at: z.string(),
  }).strict().optional(),
}).strict();

export type SizingRecord = z.infer<typeof SizingRecordSchema>;

export class ContextSizingStore {
  constructor(private readonly file = join(getLaxDir(), "local-context-sizing.json")) {}

  read(key: string): SizingRecord | null {
    return this.readAll()[key] ?? null;
  }

  write(record: SizingRecord): void {
    const clean = SizingRecordSchema.safeParse(record);
    if (!clean.success) return;
    const existing = this.readAll();
    delete existing[record.key];
    // Oldest decisions go first when the file is full.
    const kept = Object.values(existing)
      .sort((a, b) => (a.decidedAt < b.decidedAt ? 1 : -1))
      .slice(0, MAX_ENTRIES - 1);
    const entries: Record<string, SizingRecord> = { [record.key]: clean.data };
    for (const r of kept) entries[r.key] = r;
    let contents = JSON.stringify({ version: 1, entries }, null, 2);
    while (Buffer.byteLength(contents, "utf8") > MAX_STORE_BYTES && kept.length > 0) {
      delete entries[kept.pop()!.key];
      contents = JSON.stringify({ version: 1, entries }, null, 2);
    }
    const tmp = `${this.file}.tmp.${randomBytes(4).toString("hex")}`;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(tmp, contents, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.file);
    } catch {
      try { unlinkSync(tmp); } catch { /* best effort */ }
    }
  }

  private readAll(): Record<string, SizingRecord> {
    if (!existsSync(this.file)) return {};
    try {
      if (statSync(this.file).size > MAX_STORE_BYTES) return {};
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as { version?: unknown; entries?: unknown };
      if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return {};
      const out: Record<string, SizingRecord> = {};
      for (const [key, value] of Object.entries(parsed.entries).slice(0, MAX_ENTRIES)) {
        const r = SizingRecordSchema.safeParse(value);
        if (r.success && r.data.key === key) out[key] = r.data;
      }
      return out;
    } catch {
      return {}; // unreadable store = no decisions on file; the next decide rewrites it
    }
  }
}
