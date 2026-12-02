// Session ids with these prefixes are generated/internal — memory
// consolidation (dream), scheduled jobs (cron), IDE workers (ide), eval
// dry-runs, and skill-review cycles — never real user conversations.
//
// Synthetic sessions must be excluded from THREE things, and the readers had
// drifted (session-helpers excluded 2 prefixes, routes/sessions 4, dream 0):
//   1. the UI session list (a throwaway shouldn't be adoptable),
//   2. the live memory index (don't embed internal scratch),
//   3. memory_dream's input — THE bug: dream globbed every *.jsonl including
//      its own dream-*.jsonl output, re-ingesting prior dreams' embedded
//      transcripts each run. That self-ingestion compounded exponentially
//      until a single session file hit 150 MB.
//
// One source of truth so the three readers can't diverge again. Matches on
// either a raw session id ("dream-123") or its filename ("dream-123.jsonl").
//
// `eval_` has an UNDERSCORE: routes/chat.ts mints it via randomId("eval") and
// util/ids.ts formats `${prefix}_${body}`. This list said `eval-` (dash) from
// f6e5f7b0 (2026-06-09) until 2026-08-31 — a dead filter, so eval throwaways
// surfaced in the sidebar and were embedded into the live memory index.
//
// `skill-review-` mirrors background-jobs/skill-review.ts
// SKILL_REVIEW_SESSION_PREFIX (added 2026-09-01: skill-review transcripts
// are internal scratch exactly like dream output — prefix-pinned against the
// minter in test/synthetic-sessions.test.ts like the others).
// `failure-review-` mirrors background-jobs/failure-review.ts
// FAILURE_REVIEW_SESSION_PREFIX: its transcript is a harness prompt holding
// other chats' failed calls, internal scratch like a skill review's.
// `mail-watch-` mirrors background-jobs/mail-watch-prompt.ts
// MAIL_WATCH_SESSION_PREFIX: its transcript is the user's new mail, fenced as
// external content. Never memory, never recalled into a chat as one of theirs.
// `travel-watch-` mirrors background-jobs/travel-watch-prompt.ts
// TRAVEL_WATCH_SESSION_PREFIX: a flight-status lookup over web pages.
// `appchat-` mirrors server/app-chat-turn.ts APP_CHAT_SESSION_PREFIX: a thread
// an app the user allowed holds with their agents. Its "user" messages were
// written by the app's page, not by the user, so it is never memory, never
// summarized and never recalled as one of their chats; it stays in the chat
// list (below), because its turns run with the user's powers and they must be
// able to read what an app had their agents do.
// `peer-` mirrors mcp-serve/peer-session.ts PEER_SESSION_PREFIX: a thread another
// Agent X the user paired, or an app on this computer they approved, holds
// with this machine's agent over MCP. Its "user" messages were written by
// that machine's agent or that app, so the same holds as for `appchat-`:
// never memory, never summarized or recalled, and in the chat list.
export const SYNTHETIC_SESSION_PREFIXES = ["dream-", "cron-", "ide-", "eval_", "skill-review-", "failure-review-", "mail-watch-", "travel-watch-", "appchat-", "peer-"] as const;

export function isSyntheticSessionId(id: string): boolean {
  return SYNTHETIC_SESSION_PREFIXES.some((p) => id.startsWith(p));
}

// ── Internal scratch — the synthetic set minus ide- ──
//
// ide- ids are machine-minted but carry REAL user conversation (the IDE
// panel), so two downstream concerns exclude every synthetic prefix EXCEPT
// ide-: chat-list hiding and session summaries. Derived once from the one
// list above so the ide- carve-out can't drift between them.
const INTERNAL_SCRATCH_PREFIXES: readonly string[] =
  SYNTHETIC_SESSION_PREFIXES.filter((p) => p !== "ide-");

// ── Chat-list hiding — the UI concern, kept separate from "headless" ──
//
// Hidden from user-facing CHAT LISTS: the live active_chats listing
// (chat-ws/broadcast.ts listActiveChatIds, sent on broadcast AND in the
// on-connect snapshot) and cross-session search (/api/sessions/search). An
// id in active_chats makes the browser mint a sidebar row for it
// (chat-stream-store-approvals.js setActiveSidebarSet → ensure()), so a
// cron-/dream-/eval_/skill-review- id there IS a fake chat.
//
// Derived (INTERNAL_SCRATCH_PREFIXES) as the synthetic list minus `ide-`: ide- chats are live
// user-facing chats over the chat WS (the IDE panel) — they keep their live
// badge, stay searchable and are listed by /api/sessions as code sessions
// (the sidebar's Code side, session/mode.ts), while remaining synthetic for
// memory ingestion.
//
// This predicate must NEVER feed interrupt suppression. That is the other
// concern — chat-ws/broadcast.ts isHeadlessSession (eval_/skill-review-/
// dream- only) — and cron- is deliberately absent there: a cron job is a
// USER-SCHEDULED task whose failure must still nudge/notify
// (test/idle-nudge-headless.test.ts pins it). hidden ⊃ headless is pinned in
// test/chat-ws-headless-filter.test.ts.
//
// `appchat-` and `peer-` are left out too, for the opposite reason to ide-:
// not because the user is in the conversation, but because they are not, and
// it acts for them.
const CALLER_THREAD_PREFIXES: readonly string[] = ["appchat-", "peer-"];

export const CHAT_LIST_HIDDEN_PREFIXES: readonly string[] =
  INTERNAL_SCRATCH_PREFIXES.filter((p) => !CALLER_THREAD_PREFIXES.includes(p));

export function isHiddenFromChatLists(id: string): boolean {
  return CHAT_LIST_HIDDEN_PREFIXES.some((p) => id.startsWith(p));
}

// ── Caller-written history — the outside-content concern ──
//
// A thread an approved caller holds (`appchat-`, `peer-`) has user rows the
// caller wrote. Whoever starts a turn there, the owner typing into it
// included, the turn reads that history, so the session counts as holding
// outside content on every turn, typed, spoken or a caller's
// (session/turn-starter.ts recordTurnStarter records it).
// The mark itself lives in memory only (data-lineage/external.ts): without
// this, the owner's first turn in such a thread after a restart read as clean.
export function holdsCallerWrittenText(id: string): boolean {
  return CALLER_THREAD_PREFIXES.some((p) => id.startsWith(p));
}

// ── Session summaries — the memory-ingestion concern (the FOURTH reader) ──
//
// memory-bg summarizes any recent chatty session into
// memory/session-summaries, and universal-index embeds every summary it
// finds there (indexSessionSummary + the bulk source walk);
// /api/sessions/summaries serves the dir and /api/sessions/auto-summarize
// writes into it too. None of them filtered, so a chatty cron-/dream-/eval_/
// skill-review- transcript leaked into the memory index and the summaries
// surface — the same class as dream's 150 MB self-ingestion above. Internal
// scratch is not user memory.
//
// ide- MUST keep summarizing: memory-bg's mtime-vs-updatedAt re-summarize
// exists precisely for `ide-{appId}` chats — real user build/fix
// conversations whose stable ids accumulate forever. So this matches
// INTERNAL_SCRATCH (synthetic minus ide-), never the full synthetic set.
//
// Deliberately NOT isHiddenFromChatLists even though the set is identical
// today: that predicate is the UI concern, and a sidebar-visibility change
// must never silently change what enters user memory. Matches raw ids and
// filenames (`cron-x`, `cron-x.md`, `cron-x.jsonl`) like the predicates above.
export function isExcludedFromSessionSummaries(id: string): boolean {
  return INTERNAL_SCRATCH_PREFIXES.some((p) => id.startsWith(p));
}

// ── Transcript search — the past-chat concern (the FIFTH reader) ──
//
// The raw transcripts are indexed and searched as chats (the memory index's
// session lane, universal-index's transcript walk, search_past_sessions'
// exact scan), and none of them filtered: a dream run's transcript is a
// harness prompt wearing role:"user" plus the agent's consolidation work,
// and searching "truckfinder" ranked a dream run above the chat where the
// user built it (2026-10-28). A dream, an eval dry-run or a skill review is
// nobody's conversation.
//
// Narrower than summaries: a cron- transcript is the run of a job the USER
// scheduled, its prompt is the user's own task text and its result is what
// they asked for, so it stays searchable; ide- chats are real conversations.
const TRANSCRIPT_SEARCH_EXCLUDED: readonly string[] =
  INTERNAL_SCRATCH_PREFIXES.filter((p) => p !== "cron-");

export function isExcludedFromTranscriptSearch(id: string): boolean {
  return TRANSCRIPT_SEARCH_EXCLUDED.some((p) => id.startsWith(p));
}

// ── Failure counts — whose failed tool calls are the agent's work (the SEVENTH reader) ──
//
// A tool call that fails the same way in several chats is counted as one
// recurring problem (cognition/cross-session-learning/failure-patterns.ts). A
// dream, a skill review or an eval dry-run is the harness working for itself:
// a failure there says nothing about the user's work, and an eval would count
// its own fixtures. A cron- run is a job the USER scheduled and an ide- chat
// is a real conversation, so a failure in either is one the user would want
// to know keeps happening. The same set as transcript search today, kept as
// its own predicate so a search change can never move what counts as a
// recurring problem.
const FAILURE_COUNT_EXCLUDED: readonly string[] =
  INTERNAL_SCRATCH_PREFIXES.filter((p) => p !== "cron-");

export function isExcludedFromFailureCounts(id: string): boolean {
  return FAILURE_COUNT_EXCLUDED.some((p) => id.startsWith(p));
}

// ── Memory authority — who may change what the user said (the SIXTH reader) ──
//
// A dream or a skill review is a turn no person started: its "user message"
// is a prompt the harness wrote, holding old transcripts, so words in it are
// not the user asking for anything. update_fact / forget from such a session
// may change only what a model wrote (index-facts-invalidate.ts
// backgroundMayEnd). An eval dry-run plays a live user and a cron job's prompt
// is the user's own task text, so both act as the user's turn.
const ACTS_WITHOUT_USER: readonly string[] = ["dream-", "skill-review-"];

export function actsWithoutUser(id: string): boolean {
  return ACTS_WITHOUT_USER.some((p) => id.startsWith(p));
}
