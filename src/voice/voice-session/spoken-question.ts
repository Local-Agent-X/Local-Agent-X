// A question a voice turn asks out loud, and which of the user's words answer it.
//
// One rule, for a call and for the orb (public/js/drive-orb.js keeps its half by
// naming the question that was on show when a sentence began): words that began
// before the question had been said in full answer nothing. They were started
// under the question before it, or before its end, where what it is about can
// still come. Two questions in a row, "Email Bob?" and "Pay 900 to Eve?", took
// "Yes. … Go ahead." for a yes to each.

export interface SpokenQuestion {
  /** A question is waiting for the user's words. */
  waiting(): boolean;
  /** Wait for the answer to what was just queued to be spoken. `aloud`: someone
   *  says it, the engine or the client, and reports when it is over; a session
   *  with no voice only shows it, which is at once. Resolves to the
   *  words, to "" for words that answer nothing, or to null when the window
   *  closes (it opens when the question is over) or a signal fires. */
  ask(aloud: boolean, timeoutMs: number, signals: readonly AbortSignal[]): Promise<string | null>;
  /** More of what is being said reached the user's device: it isn't over yet. */
  stillSpoken(): void;
  /** All that was queued has been synthesized, and will have played at `at`. */
  spokenAt(at: number): void;
  /** What the user said, and when they began (undefined: not known). */
  heard(text: string, beganAt: number | undefined): void;
  /** Stop waiting: nobody answered. */
  drop(): void;
}

export function createSpokenQuestion(): SpokenQuestion {
  let current: { overAt: number | null; settle(text: string | null): void; openWindow(from: number): void } | null = null;
  return {
    waiting: () => current !== null,
    ask(aloud, timeoutMs, signals) {
      current?.settle(null);
      return new Promise((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const mine: NonNullable<typeof current> = {
          overAt: aloud ? null : Date.now(),
          settle(text) {
            if (current !== mine) return;
            current = null;
            clearTimeout(timer);
            resolve(text);
          },
          openWindow(from) {
            clearTimeout(timer);
            timer = setTimeout(() => mine.settle(null), from - Date.now() + timeoutMs);
          },
        };
        current = mine;
        mine.openWindow(Date.now());
        for (const signal of signals) {
          if (signal.aborted) mine.settle(null);
          else signal.addEventListener("abort", () => mine.settle(null), { once: true });
        }
      });
    },
    stillSpoken() { if (current) current.overAt = null; },
    spokenAt(at) {
      if (!current || current.overAt !== null) return;
      current.overAt = at;
      current.openWindow(at);
    },
    heard(text, beganAt) {
      if (!current) return;
      const { overAt } = current;
      current.settle(overAt !== null && beganAt !== undefined && beganAt >= overAt ? text : "");
    },
    drop() { current?.settle(null); },
  };
}
