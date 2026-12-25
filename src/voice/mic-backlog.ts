// The mic audio a call receives before its speech engine can hear it. The session holds
// each frame here and, once at ready, feeds what it held to the engine in order.

/** How much of the audio said before ready the sessions that listen here keep. */
export const EARLY_MIC_SECONDS = 15;

/** Which part of the early audio is kept:
 *   - `newestSeconds`: the most recent audio, for a session that transcribes it. Also a
 *     limit on age: a muted mic sends nothing, so without it a few frames said minutes
 *     ago would still fit and be answered at ready.
 *   - `firstFrames`: the first N frames, whatever their length. */
export type MicBacklogLimit = { newestSeconds: number } | { firstFrames: number };

const MIC_SAMPLE_RATE = 16000;

export function createMicBacklog(limit: MicBacklogLimit) {
  let held: Array<{ pcm: Int16Array; at: number }> = [];
  let samples = 0;

  function dropOldest(): void {
    samples -= held.shift()!.pcm.length;
  }

  return {
    /** Keeps a copy, so the caller may reuse its buffer. */
    hold(frame: Int16Array): void {
      if ("firstFrames" in limit && held.length >= limit.firstFrames) return;
      held.push({ pcm: new Int16Array(frame), at: Date.now() });
      samples += frame.length;
      if ("newestSeconds" in limit) {
        while (samples > limit.newestSeconds * MIC_SAMPLE_RATE) dropOldest();
      }
    },
    /** Everything kept, oldest first. The backlog is empty afterwards. */
    take(): Int16Array[] {
      if ("newestSeconds" in limit) {
        const oldest = Date.now() - limit.newestSeconds * 1000;
        while (held.length > 0 && held[0]!.at < oldest) dropOldest();
      }
      const frames = held.map((h) => h.pcm);
      held = [];
      samples = 0;
      return frames;
    },
  };
}
