// How every voice model file reaches disk, and how one model is downloaded
// once at a time. Which files a model has, where they come from, when they
// count as complete and what a failure is called stay with each
// *-model-fetch.ts.

import { createWriteStream } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

const contentLength = (res: Response): number => parseInt(res.headers.get("content-length") || "0", 10) || 0;

/** A file's size as its server states it; 0 when it can't be asked or doesn't
 *  say, and the caller estimates. */
export async function remoteFileSize(url: string, signal?: AbortSignal): Promise<number> {
  try {
    return contentLength(await fetch(url, { method: "HEAD", redirect: "follow", signal }));
  } catch { return 0; } // only the progress bar's total: the download itself reports a dead network
}

export interface ModelFileDownload {
  url: string;
  path: string;
  signal?: AbortSignal;
  /** After each chunk. `fileBytes` is 0 when the server didn't state a size. */
  onBytes: (written: number, fileBytes: number) => void;
  /** What a body shorter than the stated size is called; unset, it isn't checked here. */
  shortfall?: string;
  /** What a reply with no body is called. */
  noBody?: string;
}

/** Fetch one file to `path`, which appears only once every byte is written: a
 *  size check on a file still arriving can't pass. Nothing is kept on failure. */
export async function downloadModelFile({ url, path, signal, onBytes, shortfall, noBody }: ModelFileDownload): Promise<void> {
  const partial = `${path}.part`;
  try {
    const res = await fetch(url, { redirect: "follow", signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    if (!res.body) throw new Error(noBody ?? `No body from ${url}`);

    const fileBytes = contentLength(res);
    let written = 0;
    await pipeline(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        yield chunk;
        written += chunk.byteLength;
        onBytes(written, fileBytes);
      }
    }, createWriteStream(partial));
    if (shortfall && written < fileBytes) throw new Error(`${shortfall} — got ${written} of ${fileBytes} bytes`);
    await rename(partial, path);
  } catch (e) {
    await rm(partial, { force: true });
    throw e;
  }
}

interface Flight<T, P> {
  promise: Promise<T>;
  /** Everyone waiting on it, each with its own progress callback. */
  callers: Set<{ onProgress?: (p: P) => void }>;
  lastProgress?: P;
  stop: AbortController;
}

/** One download per key at a time. A second writer on the same files corrupts
 *  them, so a later caller joins the running download and gets its progress. */
export class SharedDownloads<T, P> {
  private readonly flights = new Map<string, Flight<T, P>>();

  /** The running download for `key` and its latest progress, if there is one. */
  running(key: string): { lastProgress?: P } | undefined {
    return this.flights.get(key);
  }

  /** Join the download for `key`, or start it. A caller whose signal aborts
   *  leaves the others waiting; the last one to leave stops the download. */
  async join(
    key: string,
    start: (onProgress: (p: P) => void, signal: AbortSignal) => Promise<T>,
    onProgress?: (p: P) => void,
    signal?: AbortSignal,
  ): Promise<T> {
    let flight = this.flights.get(key);
    // A stopped download still holds its files until it settles.
    while (flight?.stop.signal.aborted) {
      await flight.promise.catch(() => {}); // its own callers were told
      flight = this.flights.get(key);
    }
    const { promise, callers, stop } = flight ?? this.launch(key, start);
    const caller = { onProgress };
    callers.add(caller);
    return new Promise<T>((resolve, reject) => {
      const leave = () => {
        callers.delete(caller);
        if (callers.size === 0) stop.abort(signal?.reason); // rejects with the download's own error
        else reject(signal?.reason);
      };
      signal?.addEventListener("abort", leave, { once: true });
      if (signal?.aborted) leave();
      void promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", leave));
    });
  }

  private launch(key: string, start: (onProgress: (p: P) => void, signal: AbortSignal) => Promise<T>): Flight<T, P> {
    const started = { callers: new Set(), stop: new AbortController() } as Flight<T, P>;
    started.promise = start((p) => {
      started.lastProgress = p;
      for (const c of started.callers) c.onProgress?.(p);
    }, started.stop.signal).finally(() => this.flights.delete(key));
    this.flights.set(key, started);
    return started;
  }
}
