/**
 * Which runs of scheduled jobs a restart now would lose, for whatever asks before
 * one (update-restart-gate.ts): those going, from the moment they begin, and those
 * that wait for other jobs to finish, which wait minutes at most (admitRun). A job's
 * next time, and a run it is owed from before, are not: the next start has them.
 *
 * The service that runs the jobs is told of here as its runner is registered
 * (server/background-jobs/cron-runner.ts).
 */
export interface RunUnderWay {
  /** This run, and no other of its job: the same while it waits and while it goes. */
  key: string;
  /** The session its op runs in, once it is known. */
  sessionId?: string;
}

let source: () => RunUnderWay[] = () => [];

export function setRunsUnderWaySource(runs: () => RunUnderWay[]): void { source = runs; }

export function scheduledRunsUnderWay(): RunUnderWay[] { return source(); }
