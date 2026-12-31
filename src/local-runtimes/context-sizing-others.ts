/**
 * What the programs beside the chat model hold on the GPU, and the smaller
 * window they cost it: how a step-down is taken, remembered and given back.
 *
 * context-sizing-tenants.ts takes one before a load, on what the others hold;
 * context-sizing-adapt.ts takes one after a reply, on a size seen to spill or
 * page. Both record the memory measured at that moment, and the decided size
 * comes back only on a measurement that beats it, never because time passed:
 *
 *   - the others hold less than they did then, by at least what was missing;
 *   - the decided size fits beside what they hold now, by the same rule that
 *     would step it down (fitBesideOthers), so growing is not undone at once;
 *   - with the model loaded, the card has the regrowth free plus a gigabyte.
 *
 * Growing reloads the model and reads the whole prompt again (over two
 * minutes at 262,000 tokens, 2026-12-31), so on a loaded model the room must
 * also hold from one reading to another a cooldown later, and the model must
 * have had no request for as long. That is all the sizing can see of a run: a
 * run whose tool works longer than the cooldown looks like a quiet chat, and
 * can cost it one reread. A model that has to load anyway grows for free, so
 * there one reading is enough.
 */
import {
  CONTEXT_FLOOR, chooseContext, estimateResidentBytes, findPsRow, ollamaModelKey, regrowBytes, safetyMarginBytes, type PsRow,
} from "./context-sizing-core.js";
import { contentionOverrides, saveContextSizingRecord, type StepDownLimit } from "./context-sizing.js";
import type { ContextSizingStore, SizingRecord } from "./context-sizing-store.js";
import { readGpuUsedBytes, readOllamaVramBytes } from "./gpu-memory.js";

/** How long room must hold, and the model go unasked, before a loaded model
 *  is reloaded larger. */
export const CONTENTION_COOLDOWN_MS = 10 * 60_000;
/** Room kept free above what the other programs hold when they are measured:
 *  the measurement and the estimate are each good to about half a gigabyte. */
export const TENANT_SLACK_BYTES = 1024 ** 3;
/** Free VRAM a loaded model needs beyond its regrowth. Not the whole safety
 *  margin: the decided size never had that free once the margin's tenants (the
 *  desktop, the voice sidecars) moved in, and a live step-down that asked for
 *  it stayed down after the co-loaded model had gone (2.7 GB free at the
 *  decided size, 5.0 GB free stepped down, 5.8 GB asked, 2026-11-03). */
const REGROW_FREE_BYTES = 1024 ** 3;
/** A reading is good to about this, so a smaller change is not a change. */
const READING_ERROR_BYTES = 512 * 1024 * 1024;
/** How often the room is measured while a step-down waits; it takes ~2 s. */
const ROOM_READ_EVERY_MS = 60_000;

export interface OthersDeps {
  /** VRAM in use by every process on this machine's GPUs, or null. */
  gpuUsed: () => Promise<number | null>;
  /** VRAM Ollama's own processes hold, or null when it cannot be measured. */
  ollamaVram: () => Promise<number | null>;
}

/** Bytes held beside the chat model, told apart by how they were read: only
 *  readings of one kind are compared, since the estimate can be off by a
 *  constant the measurement is not. */
export interface OthersReading {
  /** Used VRAM less what Ollama's processes hold. */
  measured?: number;
  /** Used VRAM less what the sizing estimates for the model. */
  estimated?: number;
  /** VRAM of other Ollama models beyond the headroom left for them. */
  neighbours: number;
  /** What Ollama's processes hold, when measured. */
  ollama: number | null;
}

const neighbourBytes = (rows: PsRow[], model: string): number => rows
  .filter((r) => ollamaModelKey(r.name) !== ollamaModelKey(model))
  .reduce((sum, r) => sum + r.sizeVramBytes, 0);

/** VRAM Ollama's loaded models hold: the chat model by the sizing estimate at
 *  the context it is loaded at, any other by what /api/ps reports. */
export function ollamaHeldBytes(rows: PsRow[], model: string, record: SizingRecord): number {
  const chat = findPsRow(rows, model);
  const others = neighbourBytes(rows, model);
  if (!chat) return others;
  const ctx = chat.contextLength ?? record.numCtx ?? 0;
  const estimated = record.weightsBytes !== null && record.kvBytesPerToken !== null
    ? estimateResidentBytes(record.weightsBytes, record.kvBytesPerToken, ctx, record.kvFixedBytes ?? 0)
    : chat.sizeVramBytes;
  return others + Math.max(estimated, chat.sizeVramBytes);
}

/** The context that fits beside `othersBytes` of other programs, or null when
 *  the safety margin already covers them. Never above the decided size. */
export function fitBesideOthers(record: SizingRecord, othersBytes: number): number | null {
  if (!record.gpu || record.numCtx === null || record.nativeMax === null) return null;
  const beyondMargin = othersBytes + TENANT_SLACK_BYTES - safetyMarginBytes(record.gpu.totalBytes);
  if (beyondMargin <= 0) return null;
  const choice = chooseContext({
    nativeMax: record.nativeMax,
    weightsBytes: record.weightsBytes,
    kvBytesPerToken: record.kvBytesPerToken,
    kvFixedBytes: record.kvFixedBytes,
    gpu: record.gpu,
    headroomBytes: record.headroomBytes + beyondMargin,
    declaredCtx: null,
  });
  return Math.min(choice.numCtx ?? CONTEXT_FLOOR, record.numCtx);
}

/** What is held beside the chat model, given the card's `used` bytes. The card
 *  is read again after Ollama's processes and the lower reading counts, so a
 *  model that loaded or unloaded in between is never charged to someone else.
 *  Null when it cannot be told: the driver gave no figure for its own card, or
 *  Ollama cannot be measured and does not list the model (it may be loading). */
export async function readOthers(
  model: string, record: SizingRecord, rows: PsRow[], used: number | null, deps: Partial<OthersDeps>,
): Promise<OthersReading | null> {
  const neighbours = Math.max(0, neighbourBytes(rows, model) - record.headroomBytes);
  if (record.gpu?.source !== "measured") return { estimated: 0, neighbours, ollama: null }; // unified memory: Ollama's own list is all there is
  if (used === null) return null;
  const listed = findPsRow(rows, model) !== null;
  const ollama = await (deps.ollamaVram ?? readOllamaVramBytes)();
  if (ollama === null && !listed) return null;
  const reading: OthersReading = { neighbours, ollama };
  if (listed) reading.estimated = Math.max(0, used - ollamaHeldBytes(rows, model, record));
  if (ollama !== null) {
    const after = await (deps.gpuUsed ?? readGpuUsedBytes)();
    reading.measured = Math.max(0, Math.min(used, after ?? used) - ollama);
  }
  return reading;
}

/** What the others may hold when the decided size comes back, per kind of
 *  reading; an earlier step-down's limit stands when it asks for less. */
function limitFrom(reading: OthersReading | null, release: number, earlier: StepDownLimit | undefined): StepDownLimit {
  const limit: StepDownLimit = { ...earlier };
  for (const kind of ["measured", "estimated"] as const) {
    const held = reading?.[kind];
    if (held === undefined) continue;
    limit[kind] = Math.min(Math.floor(held + reading!.neighbours - release), limit[kind] ?? Infinity);
  }
  return limit;
}

/** Run at `next` because the others hold `reading`, before any load at the
 *  larger size failed. */
export function stepDownBesideOthers(key: string, next: number, reading: OthersReading, now: number): void {
  const earlier = contentionOverrides.get(key);
  contentionOverrides.set(key, {
    numCtx: next, clearSince: null, roomReadAt: null, activeAt: now,
    returnWhenOthersAtMost: limitFrom(reading, READING_ERROR_BYTES, earlier?.returnWhenOthersAtMost),
  });
}

/** Run at `next` because `applied` was seen not to stay on the card, with
 *  `missing` bytes of it elsewhere. A measured failure is kept on the record,
 *  so a restart does not try the size again either. Without any reading there
 *  is nothing a later one could beat, and the smaller size stands until LAX
 *  restarts or the model is decided anew. */
export function stepDownAfterFailure(
  key: string, record: SizingRecord, failed: { applied: number; next: number; missing: number },
  reading: OthersReading | null, now: number, store?: ContextSizingStore,
): void {
  const release = Math.max(failed.missing, READING_ERROR_BYTES) + regrowBytes(record, failed.applied);
  const limit = limitFrom(reading, release, contentionOverrides.get(key)?.returnWhenOthersAtMost);
  contentionOverrides.set(key, { numCtx: failed.next, clearSince: null, roomReadAt: null, activeAt: now, returnWhenOthersAtMost: limit });
  if (reading?.measured === undefined || limit.measured === undefined) return;
  saveContextSizingRecord({
    ...record,
    didNotHold: {
      numCtx: failed.applied, missingBytes: Math.round(failed.missing), othersBytes: Math.round(reading.measured + reading.neighbours),
      ranAt: failed.next, returnWhenOthersAtMost: limit.measured, at: new Date(now).toISOString(),
    },
  }, store);
}

/** Whether `reading` shows the memory the decided size was missing is there. */
function hasRoom(record: SizingRecord, limit: StepDownLimit, reading: OthersReading): boolean {
  const kind = (["measured", "estimated"] as const).find((k) => limit[k] !== undefined && reading[k] !== undefined);
  if (!kind) return false;
  const others = reading[kind]! + reading.neighbours;
  const fit = fitBesideOthers(record, others);
  return others <= limit[kind]! && (fit === null || fit >= record.numCtx!);
}

/** Whether the card, with the model loaded at `loadedCtx`, is short of the
 *  regrowth. The driver's one quick figure, asked before the slow ones. */
function shortOfRegrowth(record: SizingRecord, loadedCtx: number, used: number | null): boolean {
  return record.gpu?.source === "measured" && used !== null
    && record.gpu.totalBytes - used < regrowBytes(record, loadedCtx) + REGROW_FREE_BYTES;
}

/** After a reply at the stepped-down size: whether there is room for the
 *  decided one yet. Only notes it; the size changes before a load. */
export async function noteRoomAfterReply(
  key: string, model: string, record: SizingRecord, rows: PsRow[], used: number | null, now: number, deps: Partial<OthersDeps>,
): Promise<void> {
  const step = contentionOverrides.get(key);
  if (!step) return;
  if (shortOfRegrowth(record, step.numCtx, used)) { step.clearSince = null; return; }
  if (step.roomReadAt !== null && now - step.roomReadAt < ROOM_READ_EVERY_MS) return;
  step.roomReadAt = now;
  const reading = await readOthers(model, record, rows, used, deps);
  if (!reading) return;
  step.clearSince = hasRoom(record, step.returnWhenOthersAtMost, reading) ? step.clearSince ?? now : null;
}

/** Before a load: give the decided size back when the measurements above allow
 *  it. `idleMs` is how long the model has gone without a request. True when
 *  the step-down was lifted. */
export async function giveBackDecidedSize(
  key: string, model: string, record: SizingRecord, rows: PsRow[], used: number | null, idleMs: number, now: number, deps: Partial<OthersDeps>,
): Promise<boolean> {
  const step = contentionOverrides.get(key);
  if (!step) return false;
  const row = findPsRow(rows, model);
  const idle = idleMs >= CONTENTION_COOLDOWN_MS;
  if (row) {
    // Still loaded at the size that failed: only the reload the step-down
    // brings moves a paged model back onto the card.
    if (row.contextLength !== step.numCtx) return false;
    if (!idle || step.clearSince === null || now - step.clearSince < CONTENTION_COOLDOWN_MS) return false;
    if (shortOfRegrowth(record, step.numCtx, used)) { step.clearSince = null; return false; }
  }
  const reading = await readOthers(model, record, rows, used, deps);
  if (!reading) return false;
  // Not listed can also mean still loading, at the size it was just asked for.
  const loading = !row && !idle && (reading.ollama === null || reading.ollama - neighbourBytes(rows, model) > READING_ERROR_BYTES);
  if (loading) return false;
  if (!hasRoom(record, step.returnWhenOthersAtMost, reading)) { step.clearSince = null; return false; }
  contentionOverrides.delete(key);
  if (record.didNotHold) saveContextSizingRecord({ ...record, didNotHold: undefined });
  return true;
}
