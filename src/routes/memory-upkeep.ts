/**
 * Working on the memory store itself rather than reading from it: running the
 * dream, reflection and background passes on demand, re-initializing the
 * embedding provider, and checking that the store is healthy and indexes.
 *
 *   POST /api/memory/dream | reinit | background | reflect | test-index
 *   GET  /api/memory/health
 */
import type { RouteHandler } from "../server-context.js";
import { jsonResponse, readBody, safeErrorMessage } from "../server-utils.js";

import { createLogger } from "../logger.js";
const logger = createLogger("routes.memory");

export const handleMemoryUpkeepRoutes: RouteHandler = async (method, url, req, res, ctx, _role) => {
  const json = (status: number, data: unknown) => jsonResponse(res, status, data, req);

  // Manual dream trigger — the only way to run the agentic dream on demand
  // (the scheduler otherwise gates it behind shouldDream's 6h/2-session
  // window). Runs the cheap consolidation pipeline, then force-runs the
  // agentic reflection through the registered dream runner.
  if (method === "POST" && url.pathname === "/api/memory/dream") {
    const { runConsolidation } = await import("../memory/consolidation-pipeline.js");
    const consolidation = await runConsolidation(ctx.memoryIndex, { extract: {}, consolidate: true, reflect: 7 });
    const { triggerDream } = await import("../memory/dream.js");
    const dream = await triggerDream({ force: true });
    logger.info(`[memory] manual dream trigger: ran=${dream?.ran ?? "no-runner"} batches=${dream?.batches ?? 0}`);
    json(200, {
      consolidation: {
        factsExtracted: consolidation.extraction?.factsExtracted ?? 0,
        merged: consolidation.consolidation?.mergedCount ?? 0,
        reflectedEntities: consolidation.reflection?.entitiesUpdated.length ?? 0,
      },
      dream: dream ?? { ran: false, reason: "no runner registered", batches: 0, sessionsReviewed: 0 },
    });
    return true;
  }

  // Re-run the embedding-provider init. Idempotent — call after the Ollama
  // model lands post-boot (fresh install race: server boots before Ollama
  // pull finishes, so the cached provider is degraded). Returns the new
  // provider name + model + whether it's still degraded so the caller can
  // surface a clean "Memory engine: connected" status.
  if (method === "POST" && url.pathname === "/api/memory/reinit") {
    try {
      const { initOrRefreshEmbeddingProvider } = await import("../server/bootstrap-services.js");
      const result = await initOrRefreshEmbeddingProvider({
        config: ctx.config,
        dataDir: ctx.dataDir,
        secretsStore: ctx.secretsStore,
        memoryIndex: ctx.memoryIndex,
      });
      json(200, { ok: true, ...result });
    } catch (e) {
      json(500, { error: "Embedding re-init failed: " + (e as Error).message });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/api/memory/health") {
    try {
      const { MemoryOrchestrator } = await import("../orchestrator/orchestrator.js");
      json(200, MemoryOrchestrator.getInstance().getSystemHealth());
    } catch (e) {
      json(500, { error: "Memory health check failed: " + (e as Error).message });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/api/memory/background") {
    try {
      const { MemoryOrchestrator } = await import("../orchestrator/orchestrator.js");
      json(200, MemoryOrchestrator.getInstance().runBackground(ctx.memoryIndex));
    } catch (e) {
      json(500, { error: "Memory background run failed: " + (e as Error).message });
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/api/memory/reflect") {
    let body: Record<string, unknown>;
    try { body = JSON.parse(await readBody(req)); } catch { json(400, { error: "Invalid JSON body" }); return true; }
    const sinceDays = (body.since_days as number) || 7;
    json(200, await ctx.memoryIndex.reflect(sinceDays));
    return true;
  }

  // Debug: test indexChunks directly
  if (method === "POST" && url.pathname === "/api/memory/test-index") {
    try {
      const { chunkConversationPairs } = await import("../memory/chunking.js");
      const testMessages = [
        { role: "user" as const, content: "This is a test message for debugging indexChunks" },
        { role: "assistant" as const, content: "I received your test message. This confirms the ingest pipeline works." },
      ];
      const chunks = chunkConversationPairs(testMessages, "import/test/debug-" + Date.now(), "import", { source_type: "import", session_id: "test-debug" });
      logger.info(`[test-index] Created ${chunks.length} chunks, calling indexChunks...`);
      await ctx.memoryIndex.indexChunks(chunks, "import/test/debug-" + Date.now(), "import");
      logger.info(`[test-index] indexChunks returned`);
      // Verify
      const stats = ctx.memoryIndex.getStats();
      json(200, { ok: true, chunksCreated: chunks.length, totalChunks: stats.totalChunks });
    } catch (e) {
      json(500, { error: safeErrorMessage(e) });
    }
    return true;
  }

  return false;
};
