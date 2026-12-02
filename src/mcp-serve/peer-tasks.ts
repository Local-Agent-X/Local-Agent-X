// The tasks `ask` answers with: one per peer turn, kept in memory while its
// turn runs, with where the turn stands as the peer is told it and the `ask`
// calls waiting on it. Every change of where it stands, its op id and how it
// ended are written to its record on disk (peer-task-store.ts), so
// task_status answers after the turn ends and after a restart
// (peer-task-tools.ts).
//
// A peer this machine stops serving (its approval revoked, or serving turned
// off) has its running turns stopped (stopPeerTasks, which config.ts
// writeMcpServeConfig calls on every write of the setting): each task fails at
// once, so a waiting `ask` answers, and its turn is aborted by its own
// controller, the one its slot in the turn lock holds: never another turn
// that holds the thread's slot (the owner typing there), and a turn stopped
// before it took the slot takes none, so it replaces no turn there. The work
// its turns handed on (a worker, a sub-agent, a build's workers) is cancelled
// with them, and the background programs started in its threads end
// (handed-on-work.ts). task_stop stops one task the same way.
import { createLogger } from "../logger.js";
import { endCallerProcesses, stopHandedOnWork } from "./handed-on-work.js";
import { peerSessionPrefix } from "./peer-session.js";
import { writePeerTaskRecord, type PeerTaskStatus } from "./peer-task-store.js";

export interface PeerTask {
  id: string;
  peerId: string;
  /** The turn's session: the peer's thread. */
  sessionId: string;
  thread: string;
  status: PeerTaskStatus;
  reply: string;
  /** The reply may carry the owner's private content: the thread read some (peer-turn.ts). */
  private?: true;
  error?: string;
  /** The turn's op, once it has one. */
  opId?: string;
  startedAt: string;
  /** When the turn ended (closePeerTask). */
  endedAt?: string;
  /** Set when the turn was stopped (task_stop, or this machine stopped serving the peer). */
  stopped?: true;
  /** The controller the turn's slot in the turn lock holds (RunChatTurnArgs.turnAbort). */
  turnAbort: AbortController;
  /** Called whenever the status changes. */
  waiters: Set<() => void>;
}

/** How often a waiting `ask` reports that it is still waiting. */
export const PEER_PROGRESS_EVERY_MS = 10_000;

const logger = createLogger("mcp-serve");

/** The tasks whose turn is still running, by id. */
const live = new Map<string, PeerTask>();

/** Write the task's record as it stands. The final write carries the reply
 *  or the failure; a failed write is logged, and task_status then reads the
 *  last record that was written. */
function persist(task: PeerTask): void {
  try {
    writePeerTaskRecord({
      schemaVersion: 1, task: task.id, peerId: task.peerId, thread: task.thread, sessionId: task.sessionId, status: task.status,
      ...(task.opId ? { opId: task.opId } : {}),
      ...(task.status === "done" ? { reply: task.reply, ...(task.private ? { private: true as const } : {}) } : {}),
      ...(task.status === "failed" && task.error ? { error: task.error } : {}),
      startedAt: task.startedAt, ...(task.endedAt ? { endedAt: task.endedAt } : {}), updatedAt: new Date().toISOString(),
    });
  } catch (e) {
    logger.warn(`[mcp-serve] could not record task ${task.id}: ${(e as Error).message}`);
  }
}

/** A task for a turn about to start, on record (in memory and on disk) until
 *  its turn ends. Throws when its record cannot be written: a task the peer
 *  could not check later is not started. */
export function openPeerTask(id: string, peerId: string, sessionId: string, thread: string): PeerTask {
  const task: PeerTask = {
    id, peerId, sessionId, thread, status: "running", reply: "", startedAt: new Date().toISOString(), turnAbort: new AbortController(), waiters: new Set(),
  };
  writePeerTaskRecord({ schemaVersion: 1, task: id, peerId, thread, sessionId, status: "running", startedAt: task.startedAt, updatedAt: task.startedAt });
  live.set(id, task);
  return task;
}

/** The running task with this id, when it is this peer's: another peer's id reads as none. */
export function livePeerTask(peerId: string, id: string): PeerTask | null {
  const task = live.get(id);
  return task && task.peerId === peerId ? task : null;
}

/** The threads the peer's running turns are in: a new one among them is not
 *  in the chat list until its turn saves it (peer-threads.ts counts them). */
export function peerTaskSessions(peerId: string): string[] {
  return [...live.values()].filter((task) => task.peerId === peerId).map((task) => task.sessionId);
}

/** The task's turn ended, done or failed: off the running list, and its end
 *  on record, which says which of its thread's background programs were its
 *  turn's (peer-task-tools.ts). */
export function closePeerTask(task: PeerTask, status: "done" | "failed"): void {
  live.delete(task.id);
  task.endedAt = new Date().toISOString();
  if (task.status === status) persist(task);
  else setPeerTaskStatus(task, status);
}

/** The turn's op, once the turn has one: after a restart, where it stands is read from it. */
export function notePeerTaskOp(task: PeerTask, opId: string): void {
  if (task.opId === opId) return;
  task.opId = opId;
  persist(task);
}

export function setPeerTaskStatus(task: PeerTask, status: PeerTaskStatus): void {
  if (task.status === status) return;
  task.status = status;
  persist(task);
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

/** Stop one running task: it fails with `why` at once, and its turn is
 *  aborted by the controller its slot in the turn lock holds. False when it
 *  was stopped already. */
export function stopPeerTask(task: PeerTask, why: string): boolean {
  if (task.stopped) return false;
  task.stopped = true;
  task.error ??= why;
  abortIfStopped(task);
  setPeerTaskStatus(task, "failed");
  return true;
}

/**
 * Stop every running turn of the peers `served` no longer accepts, and cancel
 * the work any of their turns handed on, this run's or an earlier one's. The
 * background programs started in the threads of `dropped` (the peers this
 * write stopped serving) are ended too: a program runs in this process only,
 * so only the peers stopped now can have one, and one the owner started in
 * the thread of a peer stopped long ago is left alone. Answers how many turns
 * stopped, and the cancelling of the rest.
 */
export function stopPeerTasks(served: (peerId: string) => boolean, why: string, dropped: readonly string[] = []): { turns: number; work: Promise<number> } {
  let turns = 0;
  for (const task of live.values()) {
    if (!served(task.peerId) && stopPeerTask(task, why)) turns++;
  }
  const actor = "mcp-serve: the caller is no longer served";
  const threads = dropped.map((id) => peerSessionPrefix({ id }));
  const work = Promise.all([
    stopHandedOnWork((stamp) => !served(stamp.peerId), actor),
    threads.length ? endCallerProcesses((p) => threads.some((t) => p.startedBy?.startsWith(t) === true), actor) : 0,
  ]).then(([runs, programs]) => runs + programs, (e: Error) => {
    logger.warn(`[mcp-serve] could not cancel the work a stopped caller handed on: ${e.message}`);
    return 0;
  });
  return { turns, work };
}
