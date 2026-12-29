/**
 * Room for the programs that share the GPU with Ollama, read before a turn.
 *
 * The decided context (context-sizing.ts) leaves a fixed safety margin for
 * everything that is not a model. A voice engine is more than that margin
 * holds: with VoxCPM (5.6 GB), the Lite voice sidecar and a VPN client on the
 * 5090, qwen3.8 27B at its decided 147,456 tokens put 5.8 GB of itself in
 * system memory, and a voice reply took 112 s to start, its prompt read at
 * 1,000 tok/s and its decode falling under 1 tok/s (2026-11-18). Alone on the
 * card the same size decodes at 101 tok/s with 3.2 GB free.
 *
 * So before each turn (at most every CHECK_EVERY_MS) this measures what the
 * other programs hold: the driver's used VRAM less what Ollama's models hold.
 * Ollama's own figure for the chat model is not used, since /api/ps reports
 * the 27B at 18 GB while its runner holds ~28 GB; its size comes from the
 * sizing estimate at the context it is loaded at. When the others hold more
 * than the margin left room for, the model runs smaller until they go: a
 * contention step-down, lifted by context-sizing-adapt.ts once the card has
 * room for the decided size again.
 *
 * That subtraction only raises the suspicion. /api/ps does not list a model
 * until it has loaded, so a turn sent while its own model was loading charged
 * the 18.8 GB of it already on the card to "other programs" and cut a 163,840
 * window to the 32,768 floor (2026-12-28). A step-down is therefore taken on
 * what Ollama's processes measurably hold (gpu-memory.ts), and where that
 * cannot be read, only with the model listed.
 */
import { createLogger } from "../logger.js";
import {
  CONTEXT_FLOOR, KV_OVERHEAD_FACTOR, chooseContext, estimateResidentBytes, findPsRow, ollamaModelKey, parsePsRows,
  safetyMarginBytes, type PsRow,
} from "./context-sizing-core.js";
import { appliedContext, contentionOverrides, contextSizingRecord, ensureContextDecision, sizingKey, sizingRoot } from "./context-sizing.js";
import { readPs } from "./context-sizing-adapt.js";
import type { SizingRecord } from "./context-sizing-store.js";
import { readGpuUsedBytes, readOllamaVramBytes } from "./gpu-memory.js";

const logger = createLogger("local-runtimes.context-sizing");

/** How often the other programs' VRAM is read; a reading costs ~100 ms. */
export const CHECK_EVERY_MS = 15_000;
/** Room kept free above what the other programs hold when they are measured:
 *  the measurement and the estimate are each good to about half a gigabyte. */
export const TENANT_SLACK_BYTES = 1024 ** 3;
/** The free VRAM the decided size needs on top of its regrowth before a
 *  step-down lifts (as in context-sizing-adapt.ts). */
const LIFT_FREE_BYTES = 1024 ** 3;

export interface TenantDeps {
  ps: (root: string) => Promise<unknown>;
  /** VRAM in use by every process on this machine's GPUs, or null. */
  gpuUsed: () => Promise<number | null>;
  /** VRAM Ollama's own processes hold, or null when it cannot be measured. */
  ollamaVram: () => Promise<number | null>;
  now: () => number;
}

/** The last check per model, and its promise: a load that asks while another
 *  is still measuring waits for that answer instead of loading without it. */
const checks = new Map<string, { at: number; done: Promise<void> }>();

/** VRAM Ollama's loaded models hold: the chat model by the sizing estimate at
 *  the context it is loaded at, any other by what /api/ps reports. */
export function ollamaHeldBytes(rows: PsRow[], model: string, record: SizingRecord): number {
  const chat = findPsRow(rows, model);
  const others = rows
    .filter((r) => ollamaModelKey(r.name) !== ollamaModelKey(model))
    .reduce((sum, r) => sum + r.sizeVramBytes, 0);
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

/** What programs other than Ollama hold, or null when it cannot be told.
 *  `used` is the reading that raised the suspicion. The card is read again
 *  after Ollama's processes and the lower reading counts, so a model that
 *  loaded or unloaded in between is never charged to someone else. */
async function measuredOthers(used: number, deps: Partial<TenantDeps>): Promise<number | null> {
  const ollama = await (deps.ollamaVram ?? readOllamaVramBytes)();
  if (ollama === null) return null;
  const after = await (deps.gpuUsed ?? readGpuUsedBytes)();
  return Math.max(0, Math.min(used, after ?? used) - ollama);
}

async function checkOthers(baseUrl: string, model: string, record: SizingRecord, now: number, deps: Partial<TenantDeps>): Promise<void> {
  const [used, ps] = await Promise.all([(deps.gpuUsed ?? readGpuUsedBytes)(), (deps.ps ?? readPs)(sizingRoot(baseUrl))]);
  const rows = parsePsRows(ps);
  if (used === null || !rows || record.numCtx === null) return;
  const applied = appliedContext(baseUrl, model) ?? record.numCtx;
  const steps = (others: number): number | null => {
    const fit = fitBesideOthers(record, others);
    return fit !== null && fit < applied ? fit : null;
  };
  const suspected = Math.max(0, used - ollamaHeldBytes(rows, model, record));
  if (steps(suspected) === null) return;
  const measured = await measuredOthers(used, deps);
  if (measured === null && !findPsRow(rows, model)) return;
  const others = measured ?? suspected;
  const fit = steps(others);
  if (fit === null) return;
  const regrow = Math.ceil((record.numCtx - fit) * (record.kvBytesPerToken ?? 0) * KV_OVERHEAD_FACTOR);
  contentionOverrides.set(sizingKey(baseUrl, model), { numCtx: fit, since: now, clearSince: null, liftWhenFreeBytes: regrow + LIFT_FREE_BYTES });
  logger.warn(`${model}: other programs hold ${(others / 1e9).toFixed(1)} GB of VRAM, more than the margin left room for; running at ${fit} tokens instead of ${applied} until they free it`);
}

/**
 * Step the chat model's context down when other programs hold more VRAM than
 * the margin left room for. Throttled per model; never throws.
 */
export async function fitAroundOtherPrograms(baseUrl: string, model: string, deps: Partial<TenantDeps> = {}): Promise<void> {
  try {
    const record = contextSizingRecord(baseUrl, model);
    // A model sized into system memory already spills; another program's VRAM
    // moves more of it to RAM, which Ollama does on its own at the next load.
    if (!record || record.numCtx === null || record.gpu?.source !== "measured" || record.reason === "sized_with_ram") return;
    const key = sizingKey(baseUrl, model);
    const now = (deps.now ?? Date.now)();
    const last = checks.get(key);
    if (last && now - last.at < CHECK_EVERY_MS) return await last.done;
    const done = checkOthers(baseUrl, model, record, now, deps).catch(() => { /* a reading that fails leaves the size as it was */ });
    checks.set(key, { at: now, done });
    await done;
  } catch { /* as above */ }
}

/**
 * The num_ctx to load `model` at now: decided, or re-validated when the
 * decision on file may be stale, then fitted around the other programs on the
 * card. Undefined when LAX leaves the context to the runtime.
 *
 * Whatever is about to load the model asks here first, chat turn and
 * background warm alike. A size read any other way can differ from the one the
 * turn settles on, and each difference is another load: on 2026-12-28 the
 * first message after a restart waited for three, at 172,032 (a decision made
 * for an older Ollama), 163,840 and 32,768.
 */
export async function settledContext(baseUrl: string, model: string, waitMs: number): Promise<number | undefined> {
  await ensureContextDecision(baseUrl, model, { waitMs });
  await fitAroundOtherPrograms(baseUrl, model);
  return appliedContext(baseUrl, model);
}

export function _resetTenantChecksForTests(): void {
  checks.clear();
}
