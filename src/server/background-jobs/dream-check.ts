import { type AgentOptions } from "../../providers/types.js";
import { runAgentViaCanonical } from "../../canonical-loop/index.js";
import { SecurityLayer } from "../../security/index.js";
import type { LAXConfig, Session, ToolDefinition } from "../../types.js";
import type { SessionStore } from "../../memory/index.js";
import type { SecretsStore } from "../../secrets.js";
import type { ToolPolicy } from "../../tool-policy/index.js";
import { createLogger } from "../../logger.js";
import { DREAM_SYSTEM_PROMPT, DREAM_TOOL_NAMES } from "./prompts.js";
import { registerDreamRunner, type DreamRunResult, type SessionTranscript } from "../../memory/dream.js";
import { runDreamBatch } from "./dream-batch-run.js";
import { renderPromptSection } from "../../context/system-prompt-builder.js";
import { OP_TYPE } from "../../ops/op-types.js";

const logger = createLogger("server.background-jobs.dream");

export interface DreamCheckDeps {
  config: LAXConfig;
  dataDir: string;
  sessionStore: SessionStore;
  secretsStore: SecretsStore;
  security: SecurityLayer;
  toolPolicy: ToolPolicy;
  allAgentTools: ToolDefinition[];
  saveSession: (s: Session) => Promise<void>;
}

/**
 * Register the agentic dream as the on-demand runner. It captures the heavy
 * server deps in a closure so the scheduler, the memory_dream tool, and the
 * POST /memory/dream route can all invoke it through triggerDream() without
 * holding those deps. This is the ONLY caller of the dream-state lock.
 */
export function registerDreamRunnerForServer(deps: DreamCheckDeps): void {
  const { config, dataDir, sessionStore, secretsStore, security, toolPolicy, allAgentTools, saveSession } = deps;

  registerDreamRunner(async ({ force }): Promise<DreamRunResult> => {
    const {
      shouldDream, buildDreamPrompt, buildDreamPromptForBatch,
      listRecentSessionTranscripts, buildDreamBatches,
      startDream, completeDream, failDream,
    } = await import("../../memory/dream.js");

    // `force` drops the time/session thresholds but still honors the lock +
    // 30-min crash recovery encoded in shouldDream(minHours, minSessions).
    const gate = force ? shouldDream(0, 0) : shouldDream();
    if (!gate) {
      return { ran: false, reason: force ? "already running" : "gated", batches: 0, sessionsReviewed: 0 };
    }

    logger.info(`[dream] Starting memory consolidation${force ? " (forced)" : ""}...`);
    startDream();
    try {
      const { resolveProvider: rp } = await import("../../agent-request/index.js");
      const { provider, apiKey, model } = await rp(config, secretsStore, dataDir);
      // Dream runs on the model the user is on (owner, 2026-09-23): the
      // provider's cheap tier wrote memories on a weaker model, and may not be
      // served to the account at all (a ChatGPT plan refuses gpt-5.4-mini).
      const dreamModel = model;
      const dreamSession: Session = { id: `dream-${Date.now()}`, title: "Memory Dream", messages: [], createdAt: Date.now(), updatedAt: Date.now() };
      const dreamTools = allAgentTools.filter(t => (DREAM_TOOL_NAMES as readonly string[]).includes(t.name));

      const transcripts = listRecentSessionTranscripts(10);
      const batches = transcripts.length > 0 ? buildDreamBatches(transcripts) : [];
      const recorded: SessionTranscript[] = [];
      const skipped: SessionTranscript[] = [];

      if (batches.length === 0) {
        const result = await runAgentViaCanonical(buildDreamPrompt(), [], {
          apiKey, model: dreamModel, provider: provider as AgentOptions["provider"],
          systemPrompt: DREAM_SYSTEM_PROMPT,
          renderedPromptSections: [renderPromptSection({
            id: "memory-dream",
            label: "Memory Dream",
            type: "static",
            policy: "required",
            spentOn: "system_prompt",
            text: DREAM_SYSTEM_PROMPT,
          })],
          tools: dreamTools, security, toolPolicy,
          sessionId: dreamSession.id, maxIterations: 10, temperature: 0.3,
          callContext: "delegated",
          opType: OP_TYPE.memoryConsolidation, lane: "background",
          // The dream brief is harness-composed, not user-typed — the
          // instruction-ledger middleware must not mine constraints from it.
          harnessAuthoredTask: true,
        });
        dreamSession.messages.push(...result.messages.filter(m => m.role !== "system"));
      } else {
        for (let i = 0; i < batches.length; i++) {
          const outcome = await runDreamBatch(batches[i], async (batch) => {
            const prompt = buildDreamPromptForBatch(batch, i, batches.length);
            const result = await runAgentViaCanonical(prompt, [], {
              apiKey, model: dreamModel, provider: provider as AgentOptions["provider"],
              systemPrompt: DREAM_SYSTEM_PROMPT,
              renderedPromptSections: [renderPromptSection({
                id: "memory-dream",
                label: "Memory Dream",
                type: "static",
                policy: "required",
                spentOn: "system_prompt",
                text: DREAM_SYSTEM_PROMPT,
              })],
              tools: dreamTools, security, toolPolicy,
              sessionId: `${dreamSession.id}-b${i}`, maxIterations: 15, temperature: 0.3,
              callContext: "delegated",
              opType: OP_TYPE.memoryConsolidation, lane: "background",
              harnessAuthoredTask: true,
            });
            dreamSession.messages.push(...result.messages.filter(m => m.role !== "system"));
            return result;
          });
          recorded.push(...outcome.read, ...outcome.skipped);
          skipped.push(...outcome.skipped);
          for (const f of outcome.failures) logger.warn(`[dream] Batch ${i + 1}/${batches.length}: ${f}; its sessions stay unread for the next dream`);
        }
        for (const t of skipped) logger.warn(`[dream] Skipped session ${t.sessionId}: the model refused to read it; it will not be sent again`);
      }

      dreamSession.updatedAt = Date.now();
      saveSession(dreamSession);

      try {
        const { getUniversalIndex } = await import("../../memory/universal-index.js");
        const ui = getUniversalIndex();
        if (ui) {
          const report = await ui.backfillAll();
          if (report.totalChunksAdded > 0) {
            logger.info(`[dream] Post-dream reindex: +${report.totalChunksAdded} chunks across ${report.totalFilesScanned} files`);
          }
        }
      } catch (e) { logger.warn("[dream] Post-dream reindex failed:", (e as Error).message); }

      const recentCount = sessionStore.list().filter(s => s.updatedAt > Date.now() - 24 * 60 * 60 * 1000).length;
      // Only what a run read, or a session the model refused on its own, is marked.
      completeDream(recentCount, recorded);
      logger.info(`[dream] Memory consolidation finished (${batches.length} batch(es))`);
      return { ran: true, batches: batches.length, sessionsReviewed: recentCount, sessionsSkipped: skipped.length };
    } catch (e) {
      logger.warn("[dream] Failed:", (e as Error).message);
      failDream();
      return { ran: false, reason: `error: ${(e as Error).message}`, batches: 0, sessionsReviewed: 0 };
    }
  });

  logger.info("[dream] Runner registered");
}
