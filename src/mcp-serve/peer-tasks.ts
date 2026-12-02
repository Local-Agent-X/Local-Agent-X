// The tasks `ask` answers with: one per peer turn, kept in memory while its
// turn runs, with where the turn stands as the peer is told it and the `ask`
// calls waiting on it.
//
// A peer this machine stops serving (its approval revoked, or serving turned
// off) has its running turns stopped (stopPeerTasks, which config.ts
// writeMcpServeConfig calls on every write of the setting): each task fails at
// once, so a waiting `ask` answers, and its turn is aborted by its own
// controller, the one its slot in the turn lock holds: never another turn
// that holds the thread's slot (the owner typing there), and a turn stopped
// before it took the slot takes none, so it replaces no turn there.

/** Where a peer's turn stands, as the peer is told it. */
export type PeerTaskStatus = "running" | "needs_approval" | "done" | "failed";

export interface PeerTask {
  id: string;
  peerId: string;
  /** The turn's session: the peer's thread. */
  sessionId: string;
  thread: string;
  status: PeerTaskStatus;
  reply: string;
  error?: string;
  /** Set when this machine stopped serving the peer while the turn ran. */
  stopped?: true;
  /** The controller the turn's slot in the turn lock holds (RunChatTurnArgs.turnAbort). */
  turnAbort: AbortController;
  /** Called whenever the status changes. */
  waiters: Set<() => void>;
}

/** How often a waiting `ask` reports that it is still waiting. */
export const PEER_PROGRESS_EVERY_MS = 10_000;

/** The tasks whose turn is still running, by id. */
const live = new Map<string, PeerTask>();

/** A task for a turn about to start, on record until closePeerTask. */
export function openPeerTask(id: string, peerId: string, sessionId: string, thread: string): PeerTask {
  const task: PeerTask = { id, peerId, sessionId, thread, status: "running", reply: "", turnAbort: new AbortController(), waiters: new Set() };
  live.set(id, task);
  return task;
}

/** The threads the peer's running turns are in: a new one among them is not
 *  in the chat list until its turn saves it (peer-threads.ts counts them). */
export function peerTaskSessions(peerId: string): string[] {
  return [...live.values()].filter((task) => task.peerId === peerId).map((task) => task.sessionId);
}

/** The task's turn ended. */
export function closePeerTask(task: PeerTask): void {
  live.delete(task.id);
}

export function setPeerTaskStatus(task: PeerTask, status: PeerTaskStatus): void {
  if (task.status === status) return;
  task.status = status;
  for (const wake of [...task.waiters]) wake();
}

/** Until the task leaves "running" or `ms` pass, reporting every PEER_PROGRESS_EVERY_MS. */
export function waitForPeerTask(task: PeerTask, ms: number, progress?: (count: number) => void): Promise<void> {
  if (task.status !== "running" || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let count = 0;
    const beat = progress ? setInterval(() => progress(++count), PEER_PROGRESS_EVERY_MS) : null;
    const stop = () => {
      clearTimeout(timer);
      if (beat) clearInterval(beat);
      task.waiters.delete(stop);
      resolve();
    };
    const timer = setTimeout(stop, ms);
    task.waiters.add(stop);
  });
}

/** Abort a stopped task's turn, by its own controller only. Also called on
 *  every event of its turn, tool boundaries included (caller-turn.ts everyEvent). */
export function abortIfStopped(task: PeerTask): void {
  if (task.stopped) task.turnAbort.abort();
}

/**
 * Stop every running turn of the peers `served` no longer accepts: the task
 * fails with `why` at once and its turn is aborted. Returns how many stopped.
 */
export function stopPeerTasks(served: (peerId: string) => boolean, why: string): number {
  let stopped = 0;
  for (const task of live.values()) {
    if (served(task.peerId) || task.stopped) continue;
    task.stopped = true;
    task.error ??= why;
    abortIfStopped(task);
    setPeerTaskStatus(task, "failed");
    stopped++;
  }
  return stopped;
}
