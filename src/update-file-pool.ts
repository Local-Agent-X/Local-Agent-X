/**
 * Running an update's per-file work several files at a time.
 *
 * Backing up, restoring and copying an update's files one at a time left the
 * disk mostly idle: each file waited on its own read, hash, write and fsync,
 * and on Windows on Defender's scan of the new file. A few files in flight
 * keep an SSD busy; many more only queue behind the same scan and starve the
 * journal checkpoints a restore takes between files.
 *
 * Stops handing out work at the first failure, waits for the files already
 * in flight, then throws that failure: a half-done batch is what the
 * rollback journal is for, and nothing is started after the error.
 */
import { availableParallelism } from "node:os";

/** Files in flight at once: enough to overlap I/O and scanning, not so many
 *  that a checkpoint waits behind a long queue. */
export const UPDATE_FILE_WORKERS = Math.min(16, Math.max(4, availableParallelism()));

export async function forEachFile<T>(
  items: readonly T[], work: (item: T, index: number) => Promise<void>, workers = UPDATE_FILE_WORKERS,
): Promise<void> {
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async (): Promise<void> => {
    while (!failure && next < items.length) {
      const index = next++;
      try { await work(items[index], index); } catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, items.length)) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
}
