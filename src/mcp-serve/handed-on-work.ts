// The work an approved caller's turn handed on, found by the stamp it carries
// (ops/types.ts OpStartedByOther.peerId, peerTask), and cancelled: every op
// still open whose stamp matches (a worker it submitted, a sub-agent or
// personal agent it spawned or asked, a build's workers, the turn's own op),
// and every build running in this process that the caller started
// (auto-build/orchestrator/build-starters.ts). The stamp is carried at every
// door that starts a run (ops/spawn-doors.test.ts), so nothing a caller's
// turn hands on is missed, however deep.
//
// A background program a turn started (process_start) is no run of its own:
// it is the turn's, found by the thread it was started from and when
// (tools/process-session.ts), not counted against the caller's day, and ended
// with the turn's work (endCallerProcesses).
//
// Called when this machine stops serving a caller (peer-tasks.ts
// stopPeerTasks: a revoke, or serving turned off) and by task_stop for one
// task's work (peer-task-tools.ts). The canonical loop, the build manager and
// the program registry are loaded only when there is something of theirs to
// stop, so the setting's writer stays light.
import { createLogger } from "../logger.js";
import { opsWhere } from "../ops/op-index.js";
import type { OpStartedByOther } from "../ops/types.js";
import { buildStarters } from "../auto-build/orchestrator/build-starters.js";

const logger = createLogger("mcp-serve");

/** A stamp that names the approved caller whose turn handed the work on. */
export type CallerWorkStamp = OpStartedByOther & { peerId: string };

const namesCaller = (stamp: OpStartedByOther | undefined): stamp is CallerWorkStamp => typeof stamp?.peerId === "string";

/**
 * Cancel the open ops and running builds whose stamp `match` picks, as
 * `actor`. Answers how many it asked to stop.
 */
export async function stopHandedOnWork(match: (stamp: CallerWorkStamp) => boolean, actor: string): Promise<number> {
  const picked = (stamp: OpStartedByOther | undefined) => namesCaller(stamp) && match(stamp);
  const ops = opsWhere((facts) => facts.open).filter((op) => picked(op.startedBy));
  const builds = buildStarters().filter((b) => picked(b.startedBy));
  let stopped = 0;
  if (ops.length) {
    const { opCancel } = await import("../canonical-loop/index.js");
    for (const op of ops) if (opCancel(op.id, actor).ok) stopped++;
  }
  if (builds.length) {
    const { listActive, stopRun } = await import("../auto-build/orchestrator/manager.js");
    const running = new Set(listActive().map((run) => run.opId));
    for (const build of builds) if (running.has(build.opId) && stopRun(build.opId, "cancelled")) stopped++;
  }
  if (stopped) logger.info(`[mcp-serve] cancelled ${stopped} run(s) a caller's turns handed on (${actor})`);
  return stopped;
}

/** A background program as a caller's turn started it: the session whose call started it, and when (ms). */
export interface CallerProcess { startedBy?: string; startedAt: number }

/**
 * End the running background programs `match` picks, as `actor`. Answers how
 * many it ended.
 */
export async function endCallerProcesses(match: (program: CallerProcess) => boolean, actor: string): Promise<number> {
  const { killSessionsWhere } = await import("../tools/process-session.js");
  const ended = killSessionsWhere(match);
  if (ended) logger.info(`[mcp-serve] ended ${ended} background program(s) a caller's turns started (${actor})`);
  return ended;
}
