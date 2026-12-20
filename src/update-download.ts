/**
 * Reading an update's bytes over a connection that may drop.
 *
 * A body cut off mid-download makes fetch throw undici's bare
 * `TypeError: terminated`, which reached the update screen and update-health's
 * lastError as the whole explanation (539c3b99, 2026-12). The read is tried
 * once more, since a dropped connection is usually over by then; a second drop
 * is reported in words. An HTTP error status is an answer, not a drop: it is
 * returned for the caller to refuse, never retried here.
 */
import { createLogger } from "./logger.js";

const logger = createLogger("ota-update");

const RETRY_AFTER_MS = 2_000;

export interface FetchedBytes { ok: boolean; status: number; bytes: Buffer }

/** The HTTP GET the caller makes (ota-update.ts, registered for the network). */
export type UpdateGet = (url: string, init: { redirect: "follow" }) => Promise<Response>;

/** GET `url` and read its whole body, once more if the connection drops. */
export async function fetchUpdateBytes(get: UpdateGet, url: string, what: string, waitMs = RETRY_AFTER_MS): Promise<FetchedBytes> {
  let lastDrop = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await get(url, { redirect: "follow" });
      if (!res.ok) return { ok: false, status: res.status, bytes: Buffer.alloc(0) };
      return { ok: true, status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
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
