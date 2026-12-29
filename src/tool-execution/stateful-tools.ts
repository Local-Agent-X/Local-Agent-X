// The tools whose result depends on state that changes between otherwise-
// identical calls, read off each policy row's `liveState`
// (tool-policies.types.ts LiveState). Two dedup layers must agree on them or
// they fight:
//
//   1. resolve-tool.ts   SESSION_REPEAT_SKIP_TOOLS — session-wide identical-call
//                        dedup (cross-turn). Replaying a cached result here
//                        serves stale reality (live failure 2026-07-23: a
//                        `browser {action:"snapshot", full:true}` was deduped
//                        against a 3-hour-old login-page snapshot).
//   2. dedup-cache.ts    DEDUP_SKIP — the 60s within-op cache. Same hazard at a
//                        shorter horizon.
//
// Whether a repeated call is a loop is judged by what it returned, in
// src/agent-guards/, for every tool alike.
import { TOOL_POLICIES } from "../tool-policy/tool-policies.js";

/** Tools no earlier identical call may answer for. */
export const LIVE_STATE_TOOLS: ReadonlySet<string> =
  new Set(Object.entries(TOOL_POLICIES).filter(([, row]) => row.liveState).map(([name]) => name));
