// The voice models a call loads in this process (Kokoro, the listening model,
// the live-caption model), held between calls while "Keep voice ready" is on.
//
// Building them is the wait between opening voice and being able to talk:
// measured 2026-12-10 on a fresh process, Kokoro 0.9-4.8 s, Parakeet 1-1.5 s,
// Zipformer 0.9 s. A call leases each one by its config key; calls that want
// the same model at the same time share it (each keeps its own stream). When
// the last call lets go, the model stays loaded if voice is kept ready and is
// freed otherwise, as before.

interface Entry {
  value: Promise<unknown>;
  /** Set for a model built synchronously (leaseEngineSync). */
  built?: { v: unknown };
  users: number;
  free: (v: unknown) => void;
}

const entries = new Map<string, Entry>();
let keepReady = false;

export interface EngineLease<T> {
  value: T;
  /** Let go of the model. Idempotent. */
  release(): void;
}

function freeEntry(key: string, e: Entry): void {
  entries.delete(key);
  e.value.then((v) => { try { e.free(v); } catch { /* already freed */ } }, () => {});
}

/** The model built for `key`, shared with any call holding it, or built now. */
export async function leaseEngine<T>(
  key: string,
  build: () => T | Promise<T>,
  free: (v: T) => void,
): Promise<EngineLease<T>> {
  let e = entries.get(key);
  if (!e) {
    e = { value: Promise.resolve().then(build), users: 0, free: free as (v: unknown) => void };
    entries.set(key, e);
  }
  const entry = e;
  entry.users++;
  let value: T;
  try {
    value = (await entry.value) as T;
  } catch (err) {
    // A failed build is not kept: the next call tries again.
    entry.users--;
    if (entries.get(key) === entry) entries.delete(key);
    throw err;
  }
  return leaseOf(key, entry, value);
}

function leaseOf<T>(key: string, entry: Entry, value: T): EngineLease<T> {
  let released = false;
  return {
    value,
    release() {
      if (released) return;
      released = true;
      entry.users--;
      if (entry.users === 0 && !keepReady && entries.get(key) === entry) freeEntry(key, entry);
    },
  };
}

/** leaseEngine for a model whose build is synchronous (sherpa-onnx). */
export function leaseEngineSync<T>(key: string, build: () => T, free: (v: T) => void): EngineLease<T> {
  let entry = entries.get(key);
  if (!entry?.built) {
    const v = build();
    entry = { value: Promise.resolve(v), built: { v }, users: 0, free: free as (v: unknown) => void };
    entries.set(key, entry);
  }
  entry.users++;
  return leaseOf(key, entry, entry.built!.v as T);
}

/** Turns holding models between calls on or off. Off frees every model no
 *  call is using now. */
export function setKeepEnginesReady(on: boolean): void {
  keepReady = on;
  if (on) return;
  for (const [key, e] of [...entries]) if (e.users === 0) freeEntry(key, e);
}

export function keepEnginesReady(): boolean {
  return keepReady;
}

/** The keys of the models loaded now, for tests and the status line. */
export function loadedEngineKeys(): string[] {
  return [...entries.keys()];
}

export function _resetWarmEnginesForTests(): void {
  keepReady = false;
  entries.clear();
}
