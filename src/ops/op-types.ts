// The op types the harness creates and branches on: the one place their names are
// spelled. Op.type stays an open string (a model may label a delegated op anything),
// so code that recognizes a harness op compares against these constants, never a
// written-out literal. A misspelled literal compiles and silently never matches: the
// app design guard skipped ops typed "build_app" while builds are "app_build", so it
// told every build to redo its UI and pasted the design system in again (2026-10-14).
// op-types.test.ts fails on a raw literal compared with an op type anywhere in src/.
//
// Leaf module: no imports, so any layer can use it without a cycle.

export const OP_TYPE = {
  /** One interactive chat turn (chat-runner/create-op.ts). */
  chatTurn: "chat_turn",
  /** One voice-session turn (server/voice-ws.ts). */
  voiceTurn: "voice_turn",
  /** A build_app tool run (tools/build-app.ts). */
  appBuild: "app_build",
  /** An app build a background worker runs (server/background-jobs/worker-runner.ts). */
  appBuilder: "app_builder",
  /** A spawned sub-agent (server/handler-events.ts). */
  agentSpawn: "agent_spawn",
  /** A cron job's run (server/background-jobs/cron-runner.ts). */
  scheduledMission: "scheduled_mission",
  /** The background memory pass (server/background-jobs/dream-check.ts). */
  memoryConsolidation: "memory_consolidation",
  /** The background skill reviewer (server/background-jobs/skill-review.ts). */
  skillReview: "skill_review",
  /** The background review of a tool call that keeps failing across chats (server/background-jobs/failure-review.ts). */
  failureReview: "failure_review",
  /** The background triage of newly arrived mail (server/background-jobs/mail-watch.ts). */
  mailWatch: "mail_watch",
  /** A flight-status lookup by the travel watcher (server/background-jobs/travel-watch.ts). */
  travelWatch: "travel_watch",
  /** A self-repair run (server/background-jobs/self-edit-surgeon-runner.ts). */
  selfEdit: "self_edit",
  /** An auto-build orchestration (auto-build/orchestrator/manager.ts). */
  orchestrator: "orchestrator",
  /** One autopilot round (autopilot/round-agent.ts). */
  autopilotRound: "autopilot_round",
  /** A chat turn handed to a background op (routes/chat/delegation-handoff.ts). */
  freeform: "freeform",
  /** The short acknowledgement turn of a delegation (routes/chat/delegation-handoff.ts). */
  delegationAck: "delegation_ack",
  /** The fresh-context review of a publish (canonical-loop/publish-review-submit.ts). */
  reviewPublish: "review_publish",
  /** The fresh-context check of a deliverable (canonical-loop/verification-submit.ts). */
  verifyDeliverable: "verify_deliverable",
  /** The correction that follows a DISCREPANCIES verdict (canonical-loop/verification-correct.ts). */
  correctDeliverable: "correct_deliverable",
} as const;

export type HarnessOpType = (typeof OP_TYPE)[keyof typeof OP_TYPE];

/** One of an autonomous build's own agents: a builder (routing.buildWorker)
 *  or a reviewer (routing.buildReviewer, a skeptic or a break-it agent). Such
 *  a run never waits on the owner and is never asked about its build's files;
 *  only a builder widens its tools. Two break-it agents writing probes in one
 *  folder were taken for strangers, and the second one's write went to the
 *  owner's inbox (Shop Helper, 2026-11-29). */
export function ofAutonomousBuild(op: { contextPack?: { routing?: { buildWorker?: boolean; buildReviewer?: boolean } } } | null | undefined): boolean {
  const routing = op?.contextPack?.routing;
  return routing?.buildWorker === true || routing?.buildReviewer === true;
}

/** The app's own upkeep runs. Nobody asked for one, and what it produces is
 *  kept elsewhere (memory, skills, lessons, the inbox), so these are the only
 *  ops whose records are deleted once finished (ops/op-retention.ts). A run
 *  the user asked for or reads back (a turn, an agent, a build, a scheduled
 *  job, a review of their work) is never one of these. */
export const UPKEEP_OP_TYPES: ReadonlySet<string> = new Set([
  OP_TYPE.memoryConsolidation, OP_TYPE.skillReview, OP_TYPE.failureReview,
  OP_TYPE.mailWatch, OP_TYPE.travelWatch,
]);

/** Checks of someone else's work whose whole product is their final answer: a
 *  verdict, a review. They read and never write, so "nothing written yet" is how
 *  they are meant to end, and the nudges that push a worker to write, plan or
 *  commit must leave them alone. Live 2026-11-25: figures checks were told to
 *  write the .xlsx/.csv their brief mentions and to "take committing action",
 *  and one ran out of turns before its verdict. The correction that follows a
 *  check writes, so it is not one of these. */
export const ANSWER_ONLY_OP_TYPES: ReadonlySet<string> = new Set([
  OP_TYPE.verifyDeliverable, OP_TYPE.reviewPublish,
]);

/** Labels a MODEL gives the ops it delegates (op_submit's `type`, ops/tools/shared.ts)
 *  that the harness still treats specially. Not harness op types: nothing creates them
 *  by these names, a model chooses them. */
export const DELEGATED_OP_LABEL = {
  /** A delegated op the model labelled as an app build: it needs the in-process
   *  runtime (dev servers), like a real build. */
  buildApp: "build_app",
  /** The planning agent's read-only check of the sealed scenario boundary. */
  holdoutWallProbe: "holdout_wall_probe",
} as const;

/** What the owner's surfaces call an op that is recorded, not reported (no
 *  toast, no inbox item): its model-written task would read as work they
 *  asked for. Null for every other op. */
export function activityOnlyTitle(type: string | undefined): string | null {
  return type === DELEGATED_OP_LABEL.holdoutWallProbe ? "Sealed-test access check" : null;
}
