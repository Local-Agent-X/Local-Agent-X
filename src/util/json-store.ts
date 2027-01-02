/**
 * Canonical JSON-file persistence. Every small on-disk JSON store (persona
 * modules, trackers, caches under ~/.lax) routes through here.
 *
 * Contract (extracted from the 15 near-identical private copies this
 * replaces — emotional-memory, trust-deepening, growth-tracker-store, the
 * associative-recall/anticipatory-care/proactive persistence files, etc.):
 *   - atomic write: random-suffixed tmp file + rename; tmp unlinked
 *     best-effort on throw, error rethrown (never swallowed)
 *   - load: missing file → defaults; corrupt JSON → defaults; parsed keys
 *     merged over defaults with per-key shape validation
 *   - save: parent dir ensured; per-key array caps applied IN PLACE (so the
 *     caller's in-memory object stays in sync, matching the old copies)
 *
 * Everything is synchronous — all existing callers are sync. Callers pass an
 * explicit absolute path, or a function giving one (see createJsonStore), so
 * tests can point a store at a mkdtemp dir and never touch ~/.lax.
 *
 * Do NOT hand-roll atomicWrite/loadStore/saveStore elsewhere; extend this.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

/**
 * Atomic file write: write to a random-suffixed `<path>.tmp.<hex>` then
 * rename over the target. A bounded retry handles transient destination
 * contention from concurrent writers; other failures are immediate. The tmp
 * file is unlinked best-effort when the rename cannot complete.
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string | Buffer,
  opts?: { mode?: number; encoding?: BufferEncoding },
  operations: AtomicWriteOperations = defaultAtomicWriteOperations,
): void {
  const tmp = filePath + ".tmp." + randomBytes(4).toString("hex");
  try {
    operations.write(tmp, data, { encoding: opts?.encoding ?? "utf-8", mode: opts?.mode });
    renameAfterContention(tmp, filePath, operations);
  } catch (e) {
    try { operations.unlink(tmp); } catch { /* best-effort */ }
    throw e;
  }
}

export interface AtomicWriteOperations {
  write(path: string, data: string | Buffer, opts: { mode?: number; encoding: BufferEncoding }): void;
  rename(source: string, destination: string): void;
  unlink(path: string): void;
  wait?(ms: number): void;
}

const RENAME_CONTENTION_DELAYS_MS = [2, 4, 8, 16, 32, 64] as const;

function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Windows refusing to replace a file for a moment because another handle has
 *  it open (a reader in this process or another, a scanner, an indexer). */
export function isFileContentionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

function afterContention<R>(run: () => R, wait: (ms: number) => void = waitSync): R {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return run();
    } catch (error) {
      const delay = RENAME_CONTENTION_DELAYS_MS[attempt];
      if (!delay || !isFileContentionError(error)) throw error;
      wait(delay);
    }
  }
}

function renameAfterContention(source: string, destination: string, operations: AtomicWriteOperations): void {
  afterContention(() => operations.rename(source, destination), operations.wait);
}

const defaultAtomicWriteOperations: AtomicWriteOperations = {
  write: writeFileSync,
  rename: renameSync,
  unlink: unlinkSync,
};

/** The same operations with the contention retries made back to back, never
 *  blocking the thread. For a caller that defers a busy write itself: when the
 *  holder is an async read in this process, a blocking wait keeps that read
 *  from closing the file and only freezes the server for the length of it. */
export const ATOMIC_WRITE_WITHOUT_WAITING: AtomicWriteOperations = {
  ...defaultAtomicWriteOperations,
  wait: () => {},
};

/** mkdir -p the parent directory of `filePath`. */
export function ensureDirFor(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/**
 * Array cap applied at save time.
 *   - bare number → keep the LAST n entries (`slice(-n)`, the common
 *     append-log pattern)
 *   - `{ max, keep: "head" }` → keep the FIRST n (`slice(0, n)`), for stores
 *     that sort best-first before saving (growth-tracker, inside-references)
 */
export type CapSpec = number | { max: number; keep: "head" | "tail" };

export interface JsonStoreOptions<T extends Record<string, unknown>> {
  /** Factory (not a shared value) so each load starts from a fresh object. */
  defaults: () => T;
  /** Per-key array caps applied in place on save. */
  caps?: { [K in keyof T]?: CapSpec };
  /**
   * Optional legacy-shape adapter run on the parsed JSON before the merge
   * (e.g. emotional-memory's pre-envelope bare-array files). Return the
   * value reshaped to the current schema; shape validation still applies.
   */
  upgrade?: (parsed: unknown) => unknown;
  /**
   * For what only the user can give again (their pins). Each save leaves a copy
   * beside the file (`.last-good`), which is read where the file cannot be; an
   * unreadable file is copied (`.unreadable`, the newest one) before it is written
   * over; and nothing is saved
   * while a file that may be whole cannot be opened. `upgrade` may throw for a
   * file that parses but is not one of this store's.
   */
  keepsLastGood?: boolean;
  /** The file was read and is not JSON, so `load` answers with the defaults. */
  onDamaged?: (raw: string) => void;
  /** The file is there and could not be read, a lock for one, so `load` answers with the defaults:
   *  what it holds is not known, and a save would write over it. */
  onUnreadable?: (error: unknown) => void;
  /** Try a locked file again for about an eighth of a second, holding the thread. */
  waitsForLock?: boolean;
}

export interface JsonStore<T extends Record<string, unknown>> {
  /** Read + validate the file; defaults on missing or corrupt. */
  load(): T;
  /** Ensure dir, apply caps in place, atomically write pretty JSON. */
  save(value: T): void;
  /** load → fn(draft) → save. Returns fn's result. */
  mutate<R>(fn: (draft: T) => R): R;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Merge parsed JSON over defaults, key by key, keeping a parsed value only
 * when its shape matches the default's (array↔array, object↔object,
 * matching primitive typeof; a null default accepts anything non-nullish).
 * Unknown keys are dropped. This generalizes the per-field
 * `Array.isArray(parsed.x) ? parsed.x : []` / `parsed.y ?? fallback`
 * validation every copy hand-rolled.
 */
function mergeWithDefaults<T extends Record<string, unknown>>(base: T, parsed: unknown): T {
  if (!isPlainObject(parsed)) return base;
  for (const key of Object.keys(base) as Array<keyof T>) {
    const def = base[key];
    const val = (parsed as Record<string, unknown>)[key as string];
    if (Array.isArray(def)) {
      if (Array.isArray(val)) base[key] = val as T[typeof key];
    } else if (def === null) {
      base[key] = (val ?? null) as T[typeof key];
    } else if (isPlainObject(def)) {
      if (isPlainObject(val)) base[key] = val as T[typeof key];
    } else if (typeof val === typeof def) {
      base[key] = val as T[typeof key];
    }
  }
  return base;
}

function applyCaps<T extends Record<string, unknown>>(
  value: T,
  caps: JsonStoreOptions<T>["caps"],
): void {
  if (!caps) return;
  for (const key of Object.keys(caps) as Array<keyof T>) {
    const spec = caps[key];
    if (spec === undefined) continue;
    const arr = value[key];
    if (!Array.isArray(arr)) continue;
    const max = typeof spec === "number" ? spec : spec.max;
    const keep = typeof spec === "number" ? "tail" : spec.keep;
    if (arr.length <= max) continue;
    value[key] = (keep === "head" ? arr.slice(0, max) : arr.slice(-max)) as T[typeof key];
  }
}

const lastGoodOf = (filePath: string): string => `${filePath}.last-good`;

/**
 * `file` is the store's path, or a function giving it. Pass a function when
 * the path hangs off the data dir and the store is built at module level: it
 * is asked on every load and save, so the store follows the data dir in force
 * at that moment instead of the one at import.
 */
export function createJsonStore<T extends Record<string, unknown>>(
  file: string | (() => string),
  options: JsonStoreOptions<T>,
): JsonStore<T> {
  const { defaults, caps, upgrade, keepsLastGood = false, onDamaged, onUnreadable, waitsForLock = false } = options;
  const pathNow = typeof file === "function" ? file : () => file;

  function readText(filePath: string): string {
    const read = (): string => readFileSync(filePath, "utf-8");
    return waitsForLock ? afterContention(read) : read();
  }

  /** Throws when it is not what this store writes. */
  function valueOf(raw: string): T {
    let parsed: unknown = JSON.parse(raw);
    if (upgrade) parsed = upgrade(parsed);
    return mergeWithDefaults(defaults(), parsed);
  }

  /** What is kept, and what was wrong with the file itself, if anything: with `raw`, its text. */
  function readKept(filePath: string): { value: T; isLastGood: boolean; error?: unknown; raw?: string } {
    // existsSync also says no of a file it may not look at.
    if (!onUnreadable && !existsSync(filePath)) return { value: defaults(), isLastGood: false };
    let raw: string | undefined;
    try {
      raw = readText(filePath);
      return { value: valueOf(raw), isLastGood: false };
    } catch (error) {
      if (onUnreadable && raw === undefined && (error as NodeJS.ErrnoException).code === "ENOENT") return { value: defaults(), isLastGood: false };
      if (!keepsLastGood) return { value: defaults(), isLastGood: false, error, raw };
      try {
        return { value: valueOf(readText(lastGoodOf(filePath))), isLastGood: true, error, raw };
      } catch {
        return { value: defaults(), isLastGood: false, error, raw };
      }
    }
  }

  function load(): T {
    const { value, error, raw } = readKept(pathNow());
    if (raw !== undefined) onDamaged?.(raw);
    else if (error !== undefined) onUnreadable?.(error);
    return value;
  }

  function save(value: T): void {
    const filePath = pathNow();
    ensureDirFor(filePath);
    applyCaps(value, caps);
    const text = JSON.stringify(value, null, 2);
    if (keepsLastGood) keepUnreadable(filePath);
    atomicWriteFileSync(filePath, text);
    if (!keepsLastGood) return;
    try { atomicWriteFileSync(lastGoodOf(filePath), text); } catch { /* the file itself is saved */ }
  }

  function keepUnreadable(filePath: string): void {
    const { error, isLastGood } = readKept(filePath);
    if (error === undefined) return;
    // It could not be opened, which says nothing of what is in it.
    if ((error as NodeJS.ErrnoException).code !== undefined) {
      if (!isLastGood) throw error;
      return;
    }
    // A copy, so that a save that then fails leaves the file where it was: gone, it
    // would read as never written, and the next save would replace the last good copy too.
    copyFileSync(filePath, `${filePath}.unreadable`);
  }

  function mutate<R>(fn: (draft: T) => R): R {
    const draft = load();
    const result = fn(draft);
    save(draft);
    return result;
  }

  return { load, save, mutate };
}
