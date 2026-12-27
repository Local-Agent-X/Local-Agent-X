/**
 * MemoryManager — single facade for the memory subsystem.
 *
 * Replaces ad-hoc combinations of buildContextBlock + autoSearchContext +
 * processMessage + autoExtractAndSave + appendDailyLog scattered across the
 * agent loop. Callers depend on this class instead of reaching into individual
 * memory modules.
 *
 * Underlying machinery (MemoryIndex, MemoryOrchestrator, etc.) stays accessible
 * for routes and background jobs that legitimately need lower-level operations.
 */

import type { MemoryIndex } from "./index-core.js";
import type { FactKind, MemorySearchResult, RetainedFact } from "./types.js";
import type { SearchOptions } from "./index-search.js";
import { buildContextBlockParts, buildProfileBlock } from "./context.js";
import { autoSearchContext, type RecalledMemory } from "./auto-search-context.js";
import { autoExtractAndSave } from "./auto-extract.js";
import { findKnownProjectsInMessage, buildKnownProjectsNudge } from "./known-projects.js";
import { appendToDailyLogSafely } from "./write-safely.js";
import { requestEndOfTurnExtraction } from "./extraction-coalescer.js";
import { runAsSideWork } from "../local-runtimes/conversation-quiet.js";
import { getSessionProject } from "../session/project.js";
import { privateSessionInScope, runForSession } from "../session/private-session.js";
import { createLogger } from "../logger.js";
import { createUserEvidenceCapability } from "./promotion-gate.js";

const logger = createLogger("memory.manager");

export interface TurnContextInput {
  userMessage: string;
  sessionId: string;
  sessionMessages: Array<{ role: string; content: string }>;
  /** Codex-only: skip daily-log injection (OpenAI moderation tripping risk). */
  skipDailyLog?: boolean;
  /** Skip the orchestrator + semantic search; basic context block only. */
  liteMode?: boolean;
  /** Skip everything except buildContextBlock (bridges/cron lightweight path). */
  minimalMode?: boolean;
  /** Orchestrator judges follow-up and topical relevance by keyword only
   *  (OrchestratorInput.keywordGates). */
  keywordGates?: boolean;
  /** Do not preload the always-on dump of retained facts (`<core_memory>`).
   *  A code session works in one project folder and that dump was the largest
   *  part of its prompt (~5k of ~16k tokens on recorded turns, 2026-11-12).
   *  Nothing becomes unreachable: recall matched to the message still arrives,
   *  entities the message names still render their facts, and the prompt's
   *  recall section names the tools that fetch the rest. */
  omitCoreMemory?: boolean;
  /** How long the chat sat quiet before this message (ms since its last turn
   *  ended); absent on a new chat. A long gap makes this message a new request
   *  that may recall other chats (memory/manager.ts NEW_REQUEST_GAP_MS). */
  quietForMs?: number;
}

/**
 * A message after this long a quiet spell starts a new request: like a new
 * chat's first message, it may recall other chats (task-start recall,
 * auto-search-context.ts). A messaging channel (WhatsApp, Telegram, any added
 * later) is one chat per person that never ends, and a desktop chat can run
 * for days, so "first message of the chat" alone meant they almost never
 * recalled what happened elsewhere. A message inside an active exchange still
 * does not: that is the cross-conversation bleed the narrowing fixed.
 */
export const NEW_REQUEST_GAP_MS = 30 * 60 * 1000;

/** How long a chat sat quiet before the message now arriving, read before the
 *  message touches it: a session's updatedAt is stamped when a turn ends
 *  (routes/chat/run-chat-turn/canonical-run.ts). Undefined for a new chat.
 *  Every channel's turn passes this (chat runner, voice). */
export function quietForMs(session: { messages: readonly unknown[]; updatedAt: number }, now: number = Date.now()): number | undefined {
  return session.messages.length > 0 ? Math.max(0, now - session.updatedAt) : undefined;
}

/** True when this message starts a new request: the chat's first, or the
 *  first after NEW_REQUEST_GAP_MS of quiet. Channel-blind by construction. */
export function startsNewRequest(sessionMessages: ReadonlyArray<{ role: string }>, quietForMs?: number): boolean {
  if (!sessionMessages.some((m) => m.role === "assistant")) return true;
  return (quietForMs ?? 0) >= NEW_REQUEST_GAP_MS;
}

export interface TurnContext {
  /** The memory context's stable half (profile files, project brief,
   *  core_memory): the same bytes message to message within a session/day. */
  contextBlock: string;
  /** Its volatile half (date, today's log, entities this message names):
   *  rebuilt for every message (memory/context.ts buildContextBlockParts). */
  contextBlockVolatile: string;
  /** This turn's associative recall, unrendered: the prompt renders only the
   *  entries the chat does not already carry (agent-request/recall-carry.ts). */
  recall: RecalledMemory | null;
  /**
   * @deprecated Always empty. Cross-session summaries are no longer
   * auto-injected; the model must call `search_past_sessions` explicitly.
   * Kept on the type to avoid breaking call sites until they migrate.
   */
  smartContext: string;
  memoryContext: string;
  notifications: Array<{ type: string; message: string; priority: number }>;
  /**
   * The known-projects scanner found prior content for a domain/project the
   * user just mentioned. The recall is delivered as a NUDGE (the model must
   * call search_past_sessions to fetch it) — this flag lets callers force that
   * tool on providers that won't reach for it on their own (see
   * providerUndercallsTools).
   */
  knownProjectsFound: boolean;
}

export interface PersistTurnInput {
  userMessage: string;
  /** The part of `userMessage` the user wrote, when the app sent the message
   *  or part of it (a task ended, another chat handed work over). Only this is
   *  saved as the user's words; "" saves nothing as theirs. Absent: all of it. */
  typedText?: string;
  agentResponse: string;
  /** Skip auto-extraction + daily log (trivial tool requests). */
  skip?: boolean;
  /** Tag the daily-log entry so today_context can filter by current session. */
  sessionId?: string;
  /** The user row this turn answered — the id remember / update_fact stamp on
   *  the facts they save, so extraction can skip what the agent already saved. */
  userMessageId?: string;
  /**
   * The session ingested external (untrusted) content this run — web_fetch /
   * http_request / browser / MCP results (see data-lineage/external.ts).
   * Auto-extract then adjudicates each fact against the ingested content's
   * fingerprints: an overlapping or unprovable fact is skipped, a clean one
   * is saved under the tainted-external provenance label — an LLM paraphrase
   * of injected content erases the markers the content-based taint gate keys
   * on, so the label is what a later reader discounts by.
   * Explicit remember/memory_save tool calls are unaffected (they stay behind
   * the capability-based promotion gate). The end-of-turn profile pass mints
   * its own clean-session capability and re-reads the session taint itself
   * (end-of-turn-write.ts), so it declines on the same signal.
   */
  hasExternalTaint?: boolean;
  /**
   * This turn's OWN persisted rows (user row, tool calls, tool results,
   * mid-turn injects, final reply). The end-of-turn profile pass scans EVERY
   * row for untrusted markers — no last-user-row anchor, so an inject row
   * cannot shift the window past a marked tool result; final text alone would
   * miss the markers non-ingesting tools emit (sql_* wrappers, read_file's
   * INJECTION WARNING), which D6's tool-class registry does not cover. null
   * when persist could not recover the rows (readOpMessages fallback): tool
   * results unknown, the pass declines.
   */
  turnMessages: unknown[] | null;
}

export type RecallBy = "entity" | "kind" | "time";

export class MemoryManager {
  constructor(private readonly index: MemoryIndex) {}

  /**
   * Build everything memory contributes to a single agent turn.
   * Aggregates context block, semantic search, session-summary recall, and
   * orchestrator output. Failures in any one path degrade gracefully — the
   * other paths still return their content.
   */
  async buildTurnContext(input: TurnContextInput): Promise<TurnContext> {
    const out: TurnContext = {
      contextBlock: "",
      contextBlockVolatile: "",
      recall: null,
      smartContext: "",
      memoryContext: "",
      notifications: [],
      knownProjectsFound: false,
    };

    // The active project for this session, if the chat is nested under one.
    // Threaded into buildContextBlock so the project's brief is injected.
    const projectId = getSessionProject(input.sessionId);

    if (input.minimalMode) {
      try {
        ({ stable: out.contextBlock, volatile: out.contextBlockVolatile } = await buildContextBlockParts(this.index, { sessionId: input.sessionId, projectId, omitCoreMemory: input.omitCoreMemory }));
      } catch (e) {
        logger.warn("buildContextBlock (minimal) failed:", (e as Error).message);
      }
      return out;
    }

    if (input.liteMode) {
      try {
        ({ stable: out.contextBlock, volatile: out.contextBlockVolatile } = await buildContextBlockParts(this.index, {
          skipDailyLog: input.skipDailyLog,
          userMessage: input.userMessage,
          sessionId: input.sessionId,
          projectId,
          omitCoreMemory: input.omitCoreMemory,
        }));
      } catch (e) {
        logger.warn("buildContextBlock (lite) failed:", (e as Error).message);
      }
      return out;
    }

    // Parallelize the four independent memory operations. Sequencing them
    // turned cold-cache turns into 60-90s freezes — buildContextBlock,
    // autoSearchContext, known-projects scan, and the orchestrator each
    // spend significant time on disk + embedding queries, but they don't
    // depend on each other's results. Running them concurrently turns the
    // tail-latency-bound serial chain into a ceiling at the slowest single
    // op (typically buildContextBlock at ~10-20s, others ~3-8s).
    //
    // smartContext is intentionally left empty by default. Cross-session
    // summary recall moved to the explicit `search_past_sessions` tool —
    // the prior keyword-grep auto-inject was the root cause of recurring
    // cross-conversation bleed.
    out.smartContext = "";
    // Task-start: the session's opening user turn (no assistant reply yet),
    // or the first message after NEW_REQUEST_GAP_MS of quiet, whatever channel
    // the chat is on. A pivot inside an active exchange still won't trigger
    // (the model has `search_past_sessions` for that). Opts autoSearchContext
    // into the bounded, caveated cross-session recall addition
    // (see auto-search-context.ts).
    const lastAssistant = input.sessionMessages.filter((m) => m.role === "assistant").pop()?.content;
    const taskStart = startsNewRequest(input.sessionMessages, input.quietForMs);
    const [contextBlock, recall, knownProjectsNudge, orch] = await Promise.all([
      buildContextBlockParts(this.index, {
        userMessage: input.userMessage,
        skipDailyLog: input.skipDailyLog,
        sessionId: input.sessionId,
        projectId,
        omitCoreMemory: input.omitCoreMemory,
      }).catch((e) => {
        logger.warn("buildContextBlock failed:", (e as Error).message);
        return { stable: "", volatile: "" };
      }),
      autoSearchContext(this.index, input.userMessage, { sessionId: input.sessionId, taskStart, projectId }).catch((e) => {
        logger.warn("autoSearchContext failed:", (e as Error).message);
        return null;
      }),
      // Known-project recall trigger. One-line nudge when user mentions a
      // domain/project name we have prior content for. Bleed-safe — the
      // model has to call search_past_sessions explicitly to get content.
      findKnownProjectsInMessage(this.index, input.userMessage, {
        currentSessionId: input.sessionId,
      }).then(buildKnownProjectsNudge).catch((e) => {
        logger.warn("known-projects scan failed:", (e as Error).message);
        return "";
      }),
      // Orchestrator (signal modules + LLM classifiers under tight
      // timeouts). Returns null on failure; we treat that as "no
      // memory context to inject."
      (async () => {
        try {
          const { processMessage } = await import("../orchestrator/process-message.js");
          return await processMessage({
            message: input.userMessage,
            sessionId: input.sessionId,
            sessionMessages: input.sessionMessages,
            timeOfDay: new Date().getHours(),
            dayOfWeek: new Date().getDay(),
            agentPreviousMessage: lastAssistant || undefined,
            keywordGates: input.keywordGates,
          });
        } catch (e) {
          logger.warn("Orchestrator failed:", (e as Error).message);
          return null;
        }
      })(),
    ]);

    out.contextBlock = contextBlock.stable;
    out.contextBlockVolatile = contextBlock.volatile;
    out.recall = recall;
    if (knownProjectsNudge) {
      out.smartContext = knownProjectsNudge;
      out.knownProjectsFound = true;
    }
    if (orch) {
      out.memoryContext = orch.contextInjection ? `\n\n${orch.contextInjection}` : "";
      out.notifications = orch.notifications || [];
      if (orch.debug) {
        logger.info(
          `Orchestrator: ${orch.debug.modulesActivated.length} modules, ${orch.debug.totalTimeMs}ms`,
        );
      }
    }

    return out;
  }

  /**
   * Post-turn: extract durable facts from the exchange and append a daily-log
   * entry. Skipped for trivial tool requests. Run as the chat's work, whoever
   * calls it (a typed turn, a spoken one, a turn saved after a restart), so a
   * private chat's words go to no cloud model (session/private-session.ts).
   */
  async persistTurn(input: PersistTurnInput): Promise<void> {
    if (input.skip) return;
    await runForSession(input.sessionId, () => this.learnFromTurn(input));
  }

  private async learnFromTurn(input: PersistTurnInput): Promise<void> {
    const typed = input.typedText ?? input.userMessage;
    if (typed.trim()) {
      try {
        await autoExtractAndSave(this.index, typed, input.agentResponse, input.sessionId, input.hasExternalTaint, input.userMessageId);
      } catch (e) {
        logger.warn("autoExtractAndSave failed:", (e as Error).message);
      }
    }
    // Plans with a time the exchange settled go to the calendar, and a clash
    // with another commitment is raised (calendar/notice.ts). Not awaited:
    // nothing after the turn waits on it. After outside content was read, only
    // what the user typed may put a plan there, not words the app wrote.
    void import("../calendar/notice.js")
      .then(({ noticePlansInTurn }) => runAsSideWork(() => noticePlansInTurn({
        userMessage: input.hasExternalTaint ? typed : input.userMessage, assistantResponse: input.agentResponse,
        sessionId: input.sessionId ?? "", hasExternalTaint: input.hasExternalTaint,
      })))
      .catch((e) => logger.warn("plan notice failed:", (e as Error).message));
    // Nothing the user wrote: no line of theirs to log, and the profile pass
    // is not asked for, so what it was waiting on stays for a turn of theirs.
    if (!typed.trim()) return;
    try {
      const userSnippet = typed.slice(0, 300).replace(/\n/g, " ");
      // The daily log is read by every chat and by cloud models: a private
      // chat's own words stay in its transcript, which memory search indexes.
      if (userSnippet.length > 10 && !privateSessionInScope()) {
        const content = `User: ${userSnippet}`;
        const target = this.index.getDailyLogPath();
        const sessionId = input.sessionId ?? "default";
        const capability = createUserEvidenceCapability({
          content, target, source: "persist-turn", sessionId,
          provenance: "user_statement", confidence: 1,
          userMessage: typed, evidenceSpan: typed.slice(0, 300),
        });
        appendToDailyLogSafely({
          memory: this.index,
          source: "auto-extract",
          content,
          sessionId: input.sessionId,
          promotion: {
            origin: "user_statement", capability, evidenceContent: content, target, source: "persist-turn",
            sessionId, provenance: "user_statement", confidence: 1,
          },
        });
      }
    } catch (e) {
      logger.warn("appendDailyLog failed:", (e as Error).message);
    }
    // Fire-and-forget end-of-turn profile pass. The coalescer gates it on a
    // curate signal, serializes runs per session (latest request wins), and
    // skips when the main agent already wrote memory via tools this delta.
    // ctx is self-contained — the background run outlives the turn lock.
    if (input.sessionId) {
      try {
        requestEndOfTurnExtraction({
          sessionId: input.sessionId,
          userMessage: typed,
          assistantReply: input.agentResponse,
          turnMessages: input.turnMessages,
          memory: this.index,
        });
      } catch (e) {
        logger.warn("end-of-turn extraction enqueue failed:", (e as Error).message);
      }
    }
  }

  /** The profile-only context block (see buildProfileBlock). */
  buildProfileBlock(): Promise<string> {
    return buildProfileBlock(this.index);
  }

  /** Tool-layer semantic search. */
  search(query: string, options?: SearchOptions): Promise<MemorySearchResult[]> {
    return this.index.search(query, options);
  }

  /** Tool-layer fact retention. */
  retain(text: string, sourceFile: string, sourceLine = 0): RetainedFact[] {
    return this.index.retain(text, sourceFile, sourceLine);
  }

  /** Tool-layer recall by entity slug, fact kind, or time window. */
  recall(
    by: "entity",
    query: string,
    opts?: { limit?: number; includeInvalidated?: boolean },
  ): RetainedFact[];
  recall(
    by: "kind",
    query: FactKind,
    opts?: { limit?: number; includeInvalidated?: boolean },
  ): RetainedFact[];
  recall(
    by: "time",
    query: Date,
    opts?: { limit?: number; includeInvalidated?: boolean; until?: Date },
  ): RetainedFact[];
  recall(
    by: RecallBy,
    query: string | Date | FactKind,
    opts: { limit?: number; includeInvalidated?: boolean; until?: Date } = {},
  ): RetainedFact[] {
    const limit = opts.limit;
    const flags = { includeInvalidated: opts.includeInvalidated };
    if (by === "entity") return this.index.recallByEntity(query as string, limit ?? 20, flags);
    if (by === "kind") return this.index.recallByKind(query as FactKind, limit ?? 20, flags);
    return this.index.recallByTime(query as Date, opts.until, limit ?? 50, flags);
  }

  /** Background consolidation, compression, tier reclassification. */
  async runBackground(): Promise<import("../orchestrator/types.js").BackgroundReport> {
    const { MemoryOrchestrator } = await import("../orchestrator/orchestrator.js");
    return MemoryOrchestrator.getInstance().runBackground(this.index);
  }

}
