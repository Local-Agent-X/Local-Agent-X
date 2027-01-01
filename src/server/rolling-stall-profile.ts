/**
 * A CPU profile that is already recording when the event loop stalls.
 *
 * The sentinel's own capture starts only once the loop is back, so it records
 * the aftermath. Periodic 5–9s stalls during a muse polyglot run (2026-09-17)
 * left two aftermath profiles that were all idle time. With
 * LAX_LOOP_SENTINEL_ROLLING=1 a sampling profile runs in fixed windows; the
 * last finished window is kept in memory, and a stall writes both it and the
 * window it interrupted. A blocked loop cannot roll the window, so the stall
 * itself is always inside one of the two.
 *
 * On by default, LAX_LOOP_SENTINEL_ROLLING=0 turns it off. It used to be off
 * outside the eval servers, and the stalls users feel are 5-15 s, under the
 * 30 s that the post-stall profile waits for: twenty of them on 2026-12-13
 * dropped chats and the phone and WhatsApp links and left no record of what
 * blocked. Sampling every 5 ms costs little; a stall with no profile costs a
 * guess.
 *
 * Except on macOS, where sampling can BE the stall, so nothing samples there
 * unless LAX_LOOP_SENTINEL_ROLLING=1. V8 samples by signalling the main thread,
 * and a signal makes the kernel restart an open() that is waiting for macOS to
 * approve access to a protected folder (Documents, where the workspace is).
 * Each restart asks again from the start. When an answer takes longer than one
 * sampling interval, the open never returns: a write hung the server for nine
 * minutes, asking every 6 ms, and the requests it left queued in sandboxd hung
 * the next start too (2027-01-01). The post-stall profile signals the same way.
 */
import { mkdirSync, writeFile } from "node:fs";
import { join } from "node:path";
import { Session } from "node:inspector";
import { getLaxDir } from "../lax-data-dir.js";
import type { StallLogger as Logger } from "./event-loop-sentinel.js";
import { captureStallProfile, pruneOldStallProfiles } from "./event-loop-sentinel.js";

const WINDOW_MS = 30_000;
/** Microseconds between samples: coarse enough to be cheap over a long run. */
const SAMPLING_INTERVAL_US = 5_000;

type Capture = (lagMs: number) => string;

interface Rolling { flush: Capture }

let rolling: Rolling | null = null;

function startRolling(log: Logger): Rolling | null {
  let session: Session;
  try {
    session = new Session();
    session.connect();
  } catch (e) {
    log.warn(`[loop-sentinel] rolling profile unavailable: ${(e as Error).message}`);
    return null;
  }
  let previous: unknown = null;
  let busy = false;
  const post = (method: string, params?: object) =>
    new Promise<any>((resolve, reject) => session.post(method, params ?? {}, (err, res) => (err ? reject(err) : resolve(res))));
  const restart = async (): Promise<unknown> => {
    const { profile } = await post("Profiler.stop");
    await post("Profiler.start");
    return profile;
  };
  void (async () => {
    await post("Profiler.enable");
    await post("Profiler.setSamplingInterval", { interval: SAMPLING_INTERVAL_US });
    await post("Profiler.start");
  })().catch((e) => log.warn(`[loop-sentinel] rolling profile failed to start: ${(e as Error).message}`));
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    restart().then((p) => { previous = p; }).catch(() => {}).finally(() => { busy = false; });
  }, WINDOW_MS);
  timer.unref();
  return {
    flush(lagMs) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dir = join(getLaxDir(), "logs");
      const path = join(dir, `loop-stall-${stamp}.cpuprofile`);
      try { mkdirSync(dir, { recursive: true }); } catch { /* the write reports it */ }
      pruneOldStallProfiles(dir);
      const earlier = previous;
      busy = true;
      restart()
        .then((current) => {
          previous = null;
          // Two files: the window the stall ended in, and the one before it.
          writeFile(path, JSON.stringify(current), (e) => { if (e) log.warn(`[loop-sentinel] rolling profile write failed: ${e.message}`); });
          if (earlier) writeFile(path.replace(".cpuprofile", "-prev.cpuprofile"), JSON.stringify(earlier), () => {});
          log.error(`[loop-sentinel] rolling CPU profile covering the ${lagMs}ms stall written to ${path}`);
        })
        .catch((e) => log.warn(`[loop-sentinel] rolling profile flush failed: ${(e as Error).message}`))
        .finally(() => { busy = false; });
      return path;
    },
  };
}

/** The sentinel's profile capture: rolling unless turned off or unavailable,
 *  the post-stall one otherwise, and null on macOS unless asked for (see the
 *  header). `recordsStall` says which: only a rolling profile holds the stall
 *  itself, so only it is worth taking for a short one. */
export function defaultStallCapture(
  log: Logger,
  platform: NodeJS.Platform = process.platform,
): { capture: Capture; recordsStall: boolean } | null {
  const setting = process.env.LAX_LOOP_SENTINEL_ROLLING;
  if (platform === "darwin" && setting !== "1") return null;
  if (setting !== "0") {
    rolling ??= startRolling(log);
    if (rolling) return { capture: rolling.flush, recordsStall: true };
  }
  return { capture: (lagMs) => captureStallProfile(lagMs, log), recordsStall: false };
}
