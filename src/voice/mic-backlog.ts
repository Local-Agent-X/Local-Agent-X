// The mic audio a call receives before its speech engine can hear it. The session holds
// each frame here and, once at ready, feeds what it held to the engine in order: all at
// once (`take`) when the engine is in another process, in slices (`replay`) when it runs
// in this one.

/** How much of the audio said before ready the sessions that listen here keep. */
export const EARLY_MIC_SECONDS = 15;

/** Which part of the early audio is kept:
 *   - `newestSeconds`: the most recent audio, for a session that transcribes it. Also a
 *     limit on age: a muted mic sends nothing, so without it a few frames said minutes
 *     ago would still fit and be answered at ready.
 *   - `firstFrames`: the first N frames, whatever their length. */
export type MicBacklogLimit = { newestSeconds: number } | { firstFrames: number };

const MIC_SAMPLE_RATE = 16000;

/** Audio heard per turn of the event loop in a replay: 200 ms. The streaming recognizer
 *  decodes 320 ms at a time (its model is chunk-16), so a slice holds at most one decode:
 *  smaller slices would not shorten the longest one. A CPU four times faster than real
 *  time, slow for this model, spends about 80 ms on that decode, and 15 s is 75 slices. */
const REPLAY_SLICE_SAMPLES = MIC_SAMPLE_RATE / 5;

/** How long early audio waits, at ready, for the names the user is likely to say. They
 *  are asked for when the call opens, so they are nearly always here already. */
export const NAME_HINTS_WAIT_MS = 1000;

/** Resolves when `work` settles, either way, or after `ms`. */
export async function settledWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  await Promise.race([work.then(() => {}, () => {}), timeout]);
  clearTimeout(timer);
}

export function createMicBacklog(limit: MicBacklogLimit) {
  let held: Array<{ pcm: Int16Array; at: number }> = [];
  let samples = 0;
  let replaying = false;

  function takeOldest(): Int16Array {
    const { pcm } = held.shift()!;
    samples -= pcm.length;
    return pcm;
  }
  function dropStale(): void {
    if (!("newestSeconds" in limit)) return;
    const oldest = Date.now() - limit.newestSeconds * 1000;
    while (held.length > 0 && held[0]!.at < oldest) takeOldest();
  }

  return {
    /** Keeps a copy, so the caller may reuse its buffer. */
    hold(frame: Int16Array): void {
      if ("firstFrames" in limit && held.length >= limit.firstFrames) return;
      held.push({ pcm: new Int16Array(frame), at: Date.now() });
      samples += frame.length;
      // Live audio queued behind a replay is about to be heard: none of it is dropped.
      if ("newestSeconds" in limit && !replaying) {
        while (samples > limit.newestSeconds * MIC_SAMPLE_RATE) takeOldest();
      }
    },
    /** Everything kept, oldest first. The backlog is empty afterwards. */
    take(): Int16Array[] {
      dropStale();
      const frames = held.map((h) => h.pcm);
      held = [];
      samples = 0;
      return frames;
    },
    /** Feeds `hear` everything kept, oldest first, letting the event loop run between
     *  slices. Frames held meanwhile queue behind. `caughtUp` runs in the same step as
     *  the last frame, so the session can go live with nothing in between. */
    replay(hear: (frame: Int16Array) => void, caughtUp: () => void): void {
      dropStale();
      replaying = true;
      const slice = (): void => {
        for (let heard = 0; replaying && held.length > 0 && heard < REPLAY_SLICE_SAMPLES;) {
          const pcm = takeOldest();
          heard += pcm.length;
          hear(pcm);
        }
        if (!replaying) return;
        if (held.length > 0) { setImmediate(slice); return; }
        replaying = false;
        caughtUp();
      };
      slice();
    },
    /** Drops what is held and stops a replay under way (the session closed). */
    clear(): void {
      held = [];
      samples = 0;
      replaying = false;
    },
  };
}
