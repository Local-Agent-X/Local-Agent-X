/**
 * canonical-loop public sub-barrel: leaf-module facts about ops.
 *
 * Small predicates and types (dispatch-status discrimination, terminal
 * states, model capability lookups) needed by modules that canonical-loop's
 * own runtime graph imports back (ollama-cloud, tool files registered in the
 * tool-registry, ops/, memory ingest). Those consumers cannot import the
 * heavy index barrel without minting cycles; every source module here is a
 * leaf, so this barrel adds no reachability beyond what the old deep imports
 * had.
 *
 * index.ts also exports these symbols, so they remain part of the front-door
 * API for out-of-orbit callers.
 */
export { isDispatchFailure } from "../types.js";
export type {
	CanonicalLane,
	CanonicalOpFields,
	OpMessageRow,
	ToolDispatchStatus,
} from "../types.js";

export type { TerminalState } from "../terminal-states.js";

export { isEmbeddingModel } from "../model-capabilities.js";

export { resolveOpModel } from "../op-model.js";

// An op's committed turns and its per-op state: persistence and an in-memory
// map, both leaves. For a tool that asks "has this request built anything
// yet" (ask_user) and remembers its answer for the op.
export { readOpTurns } from "../store.js";
// The user message a turn was started with, and when: for a turn taken up again after a
// restart (tool-execution/memory-promotion-request.ts).
export { readOpMessages } from "../store.js";
// What an op's model calls cost, total and call by call, and what one call's
// prompt held (the Usage tab's drill-down, usage-report/). Both leaves.
export { aggregateOpUsage, opCallUsage, type OpCallUsage, type OpUsageAggregate } from "../op-usage.js";
export { readTurnTrace, type StoredTurnTrace } from "../turn-trace-store.js";
export { getMiddlewareState } from "../middlewares/state.js";

// Where a completed op's result opens (a built app, the newest document it
// created, a scheduled job's report): the inbox item for a spawned agent's
// run reads it (server/handler-events-agent-result.ts), as the background-op
// observer does inside the loop. Its source reads the op store and config.
export { resultUrlOfOp } from "../session-bridge-extractors.js";

// Whether an op's worker stopped heartbeating (a leaf over the op store), for
// the claims parallel agents hold on files while they work (agency/work-claims.ts).
export { isLeaseExpired } from "../lease.js";
