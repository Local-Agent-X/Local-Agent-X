# ops

**Owns:** The operation (op) model for async and delegated work — the `Op` / `ContextPack` / `OpEvent` / `OpCheckpoint` shapes, per-op persistence under the data dir's `operations/<id>/` (`operation.json`, `events.jsonl`, `checkpoint.json`), the session↔op bridge, and the context pack a worker starts from.
**Does not own:** Running an op (the turn loop) → `src/canonical-loop/`; delegation handoff from chat → `src/routes/chat/delegation-handoff.ts`; sub-agent spawning → `src/agents/`.
**Entry:** no index. Public files: `types.ts` (the shared shapes), `op-store.ts` (read/write an Op), `operation-record-file.ts` (the `operation.json` file itself), `event-log.ts` (append-only per-op events), `session-bridge.ts` (which session submitted which op), `context-pack-builder.ts`, `op-starter.ts` (who started the work an op belongs to, when not the owner: `rootStarterOf`).

## Invariants
- `types.ts` is the most-imported module in the repo: a field change reaches the loop, routes, UI event shapes and tests. Find the consumers in `docs/codebase-map.md` before editing.
- `operation.json` is written only on the supervisor side and only by `operation-record-file.ts` (flushed, then tmp + rename): an Op through `op-store.ts`, autopilot's record from `src/autopilot/`. Workers read it from the assign payload and never write it. Because no writer leaves half a record, one at rest that does not parse is moved aside as `operation.json.unreadable-<time>` and reported once (`operation-record-file.test.ts`, which also fails on a second writer).
- Events are redacted (`redactor.ts`) before `event-log.ts` persists them; the un-redacted event may stream live over WS but never reaches disk.
- `events.jsonl` is what happened; `checkpoint.json` is what resumes. Never rebuild resume state from the event log.
- A context pack carries secret names and grants only, never values.
- Work someone other than the owner started is theirs on every op it leads to: a chat turn they started is stamped `startedBy` (`src/canonical-loop/chat-runner/create-op.ts`, and the handoff's worker, `src/routes/chat/delegation-handoff.ts`), and every op a delegating op submits, spawns, wakes or asks carries it on (`delegation.ts` `delegationFrom`, read by `tools/shared.ts` `buildOpFromArgs` and `src/canonical-loop/agent-runner/run.ts` `agentRunLineage`, a harness-written task included). Every door that starts an agent run passes it or is named as only ever the owner's or the app's (`spawn-doors.test.ts`). Work with an op id and no op record (a build orchestration) notes its starter while it runs (`op-starter.ts` `noteWorkStarter`), so its workers carry it. `op-starter.ts` `rootStarterOf` also walks `parentOpId` for an op without the stamp; a lineage it cannot read to its end (a record that will not read, a loop, past 32 hops) answers `LINEAGE_UNREADABLE`, never the owner's: who-asked reads it as unrecorded, and both change gates (`src/tool-execution/own-server-change-gate.ts`, `app-change-gate.ts`) then put the change to the owner on a card. `src/tool-execution/who-asked.ts` reads it for every call with no turn of its own (`src/mcp-serve/peer-who-asked.test.ts`, `op-starter.test.ts`).

## Coupled to
| If you change | Also check | Guard |
|---|---|---|
| `types.ts` | consumers in `docs/codebase-map.md` (loop, routes, UI events) | `op-store.test.ts`, `event-log.test.ts` |
| `op-store.ts` layout | `src/canonical-loop/runtime-failover.ts`, `src/routes/chat/run-chat-turn/canonical-run.ts` | `op-store.test.ts` |
| `session-bridge.ts` | `src/canonical-loop/session-bridge-observer.ts` | none |
| `context-pack-builder.ts` | `src/self-edit/agents-rules.ts` (same AGENTS.md walk), `tools/delegated-toolset.ts` | `context-pack-builder.test.ts` |
| `tools/delegated-toolset.ts` (the worker belt: `BUILD_MUTATION_TOOLS`, and `BUILD_REACH_TOOLS`, what a build worker may also load) | `src/canonical-loop/tool-augmentation.ts` (same denylist at tool_search time; a spawned agent on the `agent` lane is bounded there and admits nothing), `src/server/background-jobs/prompts.ts` (the belt the prompt describes), `tools/work-root.ts` (what unlocks the build belt) | `tools/delegated-toolset.test.ts`, `test/delegated-worker-augment-denylist.test.ts`, `test/write-family-drift.test.ts` |
| `tools/shared.ts` session split (`sessionId: op.id` vs `parentSessionId`) | `src/canonical-loop/agent-runner/runtime-surface.ts` (recovery), `src/canonical-loop/delegated-session-lineage.ts`, `src/canonical-loop/runtime.ts` (`descriptorOwnerSessionId`) | `tools/delegated-runtime.test.ts`, `test/delegated-worker-toolset-e2e.test.ts` |
| `redactor.ts` | `event-log.ts` | `event-log.test.ts` |
| `Op.startedBy` / `delegation.ts` `delegationFrom` | `src/tool-execution/who-asked.ts` (the change gates and the peer loop gate decide by it), every op creator that takes a `TaskDelegation`, every spawn door | `op-starter.test.ts`, `spawn-doors.test.ts`, `src/mcp-serve/peer-who-asked.test.ts` |

## Tests
`npx vitest run src/ops` (PowerShell on Windows)
