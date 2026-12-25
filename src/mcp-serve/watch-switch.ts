// Turns the watch feed off the moment nobody may watch. The feed
// (watch-feed.ts) says how to close it when it opens; the setting's writer
// (config.ts) closes it when no served app holds the watch access any more. A
// leaf, so the setting never imports the feed and the run records it reads.
let close: (() => void) | null = null;

/** The feed opened: how to close it. Null once it closed itself. */
export function watchFeedOpened(closer: (() => void) | null): void {
  close = closer;
}

/** Closes the feed when it is open. */
export function closeWatchFeed(): void {
  close?.();
}
