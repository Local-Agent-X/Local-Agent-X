/**
 * Reading an update's bytes over a connection that may drop.
 *
 * A body cut off mid-download makes fetch throw undici's bare
 * `TypeError: terminated`, which reached the update screen and update-health's
 * lastError as the whole explanation (539c3b99, 2026-12). The read is tried
 * once more, since a dropped connection is usually over by then; a second drop
 * is reported in words. An HTTP error status is an answer, not a drop: it is
 * returned for the caller to refuse, never retried here.
 *
 * A connection that stays open and sends nothing counts as dropped after
 * STALL_MS. The limit is on silence, never on the whole download: a slow line
 * may take as long as it needs, and an install under way holds every restart
 * (update-restart-gate.ts), so one that hangs must end.
 */
import { createLogger } from "./logger.js";

const logger = createLogger("ota-update");

const RETRY_AFTER_MS = 2_000;
/** This long without a byte, and the connection is taken for dropped. */
export const STALL_MS = 60_000;

export interface FetchedBytes { ok: boolean; status: number; bytes: Buffer }

/** The HTTP GET the caller makes (ota-update.ts, registered for the network). */
export type UpdateGet = (url: string, init: { redirect: "follow"; signal: AbortSignal }) => Promise<Response>;

/** One GET, read to its end, or an error once nothing has arrived for STALL_MS. */
export async function readWhileItArrives(get: UpdateGet, url: string): Promise<FetchedBytes> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let giveUp: (error: Error) => void = () => {};
  const silence = new Promise<never>((_, reject) => { giveUp = reject; });
  const heard = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => giveUp(new Error(`nothing arrived for ${STALL_MS / 1000} seconds`)), STALL_MS);
  };
  try {
    heard();
    const res = await Promise.race([get(url, { redirect: "follow", signal: stop.signal }), silence]);
    if (!res.ok) return { ok: false, status: res.status, bytes: Buffer.alloc(0) };
    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    while (reader) {
      heard();
      const { done, value } = await Promise.race([reader.read(), silence]);
      if (done) break;
      chunks.push(value);
    }
    return { ok: true, status: res.status, bytes: Buffer.concat(chunks) };
  } finally {
    clearTimeout(timer);
    stop.abort(); // closes a connection given up on; one read to its end is closed already
  }
}

/** GET `url` and read its whole body, once more if the connection drops. */
export async function fetchUpdateBytes(get: UpdateGet, url: string, what: string, waitMs = RETRY_AFTER_MS): Promise<FetchedBytes> {
  let lastDrop = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await readWhileItArrives(get, url);
    } catch (error) {
      lastDrop = (error as Error).message;
      if (attempt === 1) {
        logger.warn(`[ota] the download of ${what} was cut off (${lastDrop}); trying once more`);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
    }
  }
  throw new Error(`The download of ${what} was interrupted twice (the connection dropped: ${lastDrop}). Nothing was installed; try updating again.`);
}
