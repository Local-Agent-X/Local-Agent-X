# memory

**Owns:** Long-term memory storage and recall — `MemoryIndex` (chunking, embeddings, hybrid FTS5 + sqlite-vec search, facts, entities), `MemoryManager` (context build, recall, extraction, persistence) and `SessionStore` (chat transcripts under the data dir).
**Does not own:** Persona/cognition → `src/cognition/`; embedding backends → `src/embedding-providers/`; chat-export ingest → `src/conversation/`; token-budget compaction → `src/context-manager/`.
**Entry:** `index.ts` — `MemoryIndex` (`index-core.ts`), `MemoryManager` (`manager.ts`), `SessionStore` (`session-store.ts`), `createMemoryTools`. Routes and background jobs may use the lower modules directly.

## Invariants
- Every memory write goes through `runMemoryGate` / `appendToDailyLogSafely` (`write-safely.ts`): taint check → sanitize → secret redaction → write. Callers may raise the threshold, never skip the chain.
- Schema changes are migrations in `index-schema-migrations.ts`; `index-schema.ts` must keep working when FTS5 or sqlite-vec is unavailable (that search mode degrades, nothing throws).
- One writer, one cut, one clock for search chunks. `index-ingest.ts` `indexChunksIdempotent` is the only code that writes a chunk row; a file reaches it through `index-memory-file.ts` whether LAX wrote it (`universal-index.ts`) or the sync pass noticed it (`index-sync.ts`). `chunk-documents.ts` says how each kind is cut. Changing a cut needs a migration that blanks those files' stamps (v23), so they are cut again once in the background.
- `chunks.updated_at` is the age recall shows and is decided by `chunk-clock.ts`: it is the age of the oldest line a chunk retains, so re-indexing never makes old content read as new. It is not when the chunk changed and never the date of an event: for "what is new since", read `changed_at`.
- Vectors are only comparable within one provider+model; `index-embedding-reconcile.ts` records the signature and a switch goes through the re-embed path (`index-core-reembed.ts`), not a schema edit.
- Every change to a fact is logged by SQLite triggers in `fact_events` (`fact-events.ts`) and can be undone (`fact-undo.ts`). Set who is acting with `withFactActor`. Upkeep never deletes a fact: the only delete is the user's explicit erase (`index-forget.ts` `forgetFacts`), which scrubs the log and tells sync never to bring it back.
- Every end of a fact goes through `invalidateFact`, which checks who may end what: a resolver needs `resolverMayEnd`, a session no person started (`actsWithoutUser`) may end only what a model wrote.
- The newest statement is the current one, by the facts' own times. `fact-corrections.ts` is the one answer to what a new statement ends (its opposite, `fact-opposites.ts`, or what is on record as having shown it false) and when a repeat, proven to be the user saying it again, takes the place of its old copy as the newest; every writer of facts asks it. It ends a fact the user gave only when the save proves they say exactly the new statement (`ownerSaysExactly` in `promotion-gate.ts`), never two facts of one message, and never again one whose end the user undid (`endUndone` in `fact-events.ts`). Otherwise both facts stay for the resolver.
- A prohibition outlasts its opposite, whoever wrote either, unless it is proven that the user now says that opposite (`promotion-gate.ts` `saidAgainst`, asked by facts, profiles, agent notes and project briefs). Proof is all of: the save quotes the newest message; that message is wholly the user's own words on record, with no paste, attachment or page text on it, and holds nothing but letters, digits, spaces and plain stops; it IS the new rule and nothing else, by the closed list at the top of `owner-statement.ts`; and the rule is the prohibition's exact opposite. A share of words is never proof, and the classifier can only veto. A proven rule retires the prohibition: a fact stays as history, a profile line is noted in `.profile-sources.jsonl`. After a veto both stay, and the note only keeps the rule beside the prohibition until that is said or saved again (`profile-sources.ts` `ownersRuleOver`). Not proven, so the prohibition stands: a request among other sentences, another wording, a yes to the agent's question, an earlier message. A line not kept is told to the agent by every tool that saves one (`settled-rules.ts` `settledRulesNote`, the one wording); the end-of-turn pass logs it.
- The facts layer is snapshotted daily to `memory-backups/` and restored from there when the database cannot be opened (`db-backup.ts`).
- After a chat reads outside content, a model's save to memory needs the user's yes (`promotion-gate.ts`, asked from `src/tool-execution/require-approval.ts`). One exception widens a yes: in a personal agent's chat, the user's yes to a save of that agent's notes covers its later notes in the same chat (`agent-note-chat-grant.ts`, in memory only, so a restart asks again), and the card says so. No other target is covered.
- Recalled text enters the prompt as untrusted data (`asRecalledData` in `src/context/system-prompt-builder.ts`), never as instructions.
- One memory across every channel. A chat on any channel (desktop, phone, voice, WhatsApp, Telegram, any added later) is indexed when it is saved, and recalls other chats and what LAX told the user (`inbox-recall.ts`, source `inbox`) on a new request: its first message, or the first after `NEW_REQUEST_GAP_MS` of quiet (`manager.ts` `startsNewRequest`, which takes no channel). Never inside an active exchange. Pinned per channel by `src/session/channel-memory.contract.test.ts`.

## Coupled to
| If you change | Also check | Guard |
|---|---|---|
| `write-safely.ts` | `src/sanitize.ts` (`checkMemoryTaint`), `src/security/secrets/index.ts` (`redact`) | `write-safely.test.ts` |
| `index-schema.ts` | `index-schema-migrations.ts`, `index-sync.ts` | `index-schema-migrations.test.ts` |
| `chunk-documents.ts`, `index-ingest.ts` | `retrieval-format.ts` (reads a chunk as lines or as an exchange), a re-cut migration | `index-lane-hash-consistency.test.ts`, `recut-existing-index.test.ts`, `chunk-documents.bench.test.ts` |
| `session-store.ts` / `session-message-log.ts` | `src/routes/chat/`, `src/sync/` | `session-store-metadata.test.ts`, `session-provenance-contract.test.ts` |
| `index-facts-invalidate.ts` (who may end a fact) | `fact-events.ts`, `fact-undo.ts`, `supersede-sweep.ts`, `tools/facts.ts` | `fact-events.test.ts`, `supersede-sweep.test.ts` |
| `facts` columns | `fact-events.ts` (its triggers copy every column), `db-backup.ts`, `src/sync/facts-sync.ts` | `fact-events.test.ts`, `db-backup.test.ts` |
| `types.ts` (`MemoryConfig`, `FactKind`) | `src/routes/memory.ts`, `src/memory/tools.ts` | none |

## Tests
`npx vitest run src/memory` (PowerShell on Windows)
