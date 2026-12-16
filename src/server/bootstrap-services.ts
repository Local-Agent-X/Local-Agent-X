import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { getLaxDir } from "../lax-data-dir.js";
import { platformRoot } from "../platform-root.js";
import { loadSettings } from "../settings.js";
import { SecurityLayer } from "../security/index.js";
import { installedToolPolicy, type LiveToolPolicy } from "../tool-policy/index.js";
import { SessionStore, MemoryIndex, MemoryManager, ensurePersonalityFiles } from "../memory/index.js";
import { SecretsStore } from "../secrets.js";
import { PROVIDERS } from "../providers/registry.js";
import { AgentSync } from "../sync/index.js";
import { adoptPulledSessions } from "../sync/on-sessions-pulled.js";
import { RBACManager, setCommandedAgentToken, setInternalAgentToken } from "../rbac.js";
import { setBrowserAuthContext } from "../browser/index.js";
import { CronService } from "../cron/cron-service.js";
import { IntegrationRegistry, setActiveIntegrationRegistry } from "../integrations/index.js";
import { setServerPort } from "../server-utils.js";
import { fetchLocalOllamaTags } from "../ollama-cloud.js";
import { askReachableFairly } from "../embedding-providers/ollama.js";
import { embeddingModelInstalled, decideEmbeddingModelAction } from "./embedding-model-match.js";
import { startEventLoopSentinel } from "./event-loop-sentinel.js";
import { startHeapGrowthWatch } from "./heap-growth-watch.js";
import { DEFAULT_EMBEDDING_PROVIDER } from "../embedding-providers/types.js";
import type { LAXConfig } from "../types.js";

import { createLogger } from "../logger.js";
import { seedSessionProjects } from "../session/project.js";
import { wireScratchCheckoutAccess } from "../agency/scratch-checkout.js";
const logger = createLogger("server.bootstrap-services");

export interface BootstrappedServices {
  security: SecurityLayer;
  publicDir: string;
  dataDir: string;
  toolPolicy: LiveToolPolicy;
  rbac: RBACManager;
  agentSync: AgentSync;
  sessionStore: SessionStore;
  memoryIndex: MemoryIndex;
  memoryManager: MemoryManager;
  secretsStore: SecretsStore;
  cronService: CronService;
  integrations: IntegrationRegistry;
  loadSavedSettings: () => Record<string, unknown>;
}

/**
 * Initialize (or re-initialize) the embedding provider. Idempotent — safe to
 * call multiple times. Extracted from inline bootstrap code so it can be
 * re-run when the source state changes (e.g. Ollama finishes pulling a model
 * AFTER server boot, or the user changes embeddingModel in settings).
 *
 * Caching-at-boot was the visible failure on 2026-05-17 fresh install: the
 * server boots immediately after the .app launches, and Ollama's pull may
 * still be in flight (~670MB takes a minute). The embedding provider was
 * stored in a degraded state and never re-checked — memory-recall stayed
 * keyword-only until the user manually restarted the app.
 *
 * Returns the resolved provider and a `degraded` flag (true if the chosen
 * provider couldn't be backed by its preferred model — e.g. ollama unreachable
 * or model still missing).
 */
/** The key a keyed embedding provider is created with: the provider's own key
 *  order (auth-provider.ts), so embeddings use the key chat uses. Local-only
 *  mode is enforced by the embedding provider itself. */
async function embeddingApiKey(embProvider: string, config: LAXConfig, secretsStore: SecretsStore): Promise<string | undefined> {
  if (embProvider !== "openai" && embProvider !== "gemini") return undefined;
  return (await PROVIDERS[embProvider].auth.resolve({ configOpenAIKey: config.openaiApiKey }, secretsStore))?.credential;
}

/** Ask Ollama to pull the fallback embedding model, unless it is installed.
 *  Throws what the request throws; each caller decides whether that matters. */
async function pullFallbackEmbedderIfMissing(ollamaUrl: string, fallbackModel: string, installed: string[]): Promise<void> {
  if (embeddingModelInstalled(fallbackModel, installed)) return;
  await fetch(`${ollamaUrl}/api/pull`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: fallbackModel, stream: false }),
    signal: AbortSignal.timeout(120_000),
  });
  logger.info(`[memory] Pulled ${fallbackModel} as fallback`);
}

export async function initOrRefreshEmbeddingProvider(deps: {
  config: LAXConfig;
  dataDir: string;
  secretsStore: SecretsStore;
  memoryIndex: MemoryIndex;
  /** Monotonic clock, injected in tests. Used only to tell a truthful "Ollama
   *  is unreachable" from one decided while the event loop was blocked. */
  now?: () => number;
}): Promise<{ providerName: string; model: string; degraded: boolean }> {
  const { config, dataDir, secretsStore, memoryIndex } = deps;
  try {
    const { createEmbeddingProvider } = await import("../embedding-providers/index.js");
    const settings = loadSettings() as Record<string, any>;
    const embProvider = settings.embeddingProvider || DEFAULT_EMBEDDING_PROVIDER;
    const embModel = settings.embeddingModel || undefined;

    let degraded = false;
    // The model the provider is actually created with. For the ollama path
    // this is the guard-resolved target (a refused settings value falls back
    // to the default embedder) — the raw settings value must never reach
    // createEmbeddingProvider, or the pre-warm below would load it anyway.
    let resolvedEmbModel = embModel;

    if (embProvider === "ollama") {
      let targetModel = embModel || "mxbai-embed-large";
      const fallbackModel = "nomic-embed-text";
      try {
        const ollamaUrl = (settings.ollamaUrl || "http://127.0.0.1:11434").replace(/\/$/, "");
        // Boot is exactly when this loop is busiest, and the tags probe's own
        // 1.5s connect timer fires the instant a blocked loop resumes — which
        // is how a live Ollama (PID listening since the day before, /api/tags
        // 200) got logged as unreachable and left memory on keyword search.
        // askReachableFairly re-asks a "no" the clock says was never a fair
        // hearing; a real "no" still lands on the first ask.
        const tags = await askReachableFairly(() => fetchLocalOllamaTags(ollamaUrl), deps.now);
        let decision = decideEmbeddingModelAction(targetModel, tags);
        if (decision.action === "refuse") {
          // Invariant: never use or auto-pull a non-embedding model, no
          // matter what settings.json says (a broken Settings dropdown once
          // saved gpt-oss:120b here and boot pulled+warmed 65GB). Fall back
          // to the default embedder and say so loudly — the setting itself
          // is only fixable by the user.
          logger.error(`[memory] embeddingModel "${targetModel}" ${decision.reason}. Using mxbai-embed-large instead — fix Settings → Memory → Embedding Model.`);
          targetModel = "mxbai-embed-large";
          decision = decideEmbeddingModelAction(targetModel, tags);
        }
        resolvedEmbModel = targetModel;
        if (decision.action !== "retry") {
          const installed = tags.models.map(m => m.name);
          if (decision.action === "pull") {
            logger.info(`[memory] Model "${targetModel}" not found in Ollama. Pulling... (this may take a minute on first run)`);
            try {
              const pullRes = await fetch(`${ollamaUrl}/api/pull`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: targetModel, stream: false }),
                signal: AbortSignal.timeout(300_000),
              });
              if (pullRes.ok) {
                // Ollama's non-streaming /api/pull can report 200 without the
                // model actually landing — trust /api/tags, not the pull.
                const recheck = await fetchLocalOllamaTags(ollamaUrl);
                const recheckNames = recheck.models.map(m => m.name);
                if (recheck.reachable && embeddingModelInstalled(targetModel, recheckNames)) {
                  logger.info(`[memory] Pulled ${targetModel} successfully`);
                } else {
                  logger.warn(`[memory] Pull of ${targetModel} reported ok but model not in tags (installed: ${recheckNames.join(", ") || "none"}) — will retry.`);
                  return { providerName: "ollama", model: targetModel, degraded: true };
                }
              } else {
                degraded = true;
                logger.warn(`[memory] Failed to pull ${targetModel} — trying ${fallbackModel}`);
                await pullFallbackEmbedderIfMissing(ollamaUrl, fallbackModel, installed);
              }
            } catch (pullErr) {
              degraded = true;
              logger.warn(`[memory] Model pull failed: ${(pullErr as Error).message}`);
              try { await pullFallbackEmbedderIfMissing(ollamaUrl, fallbackModel, installed); } catch {}
            }
          }
        } else {
          // Don't wire a provider that can't reach Ollama — memoryIndex stays
          // null → clean FTS fallback, and a degraded retry costs only the tags
          // probe, not the one-time signature/heal scan setEmbeddingProvider
          // runs. The caller's retry loop re-attempts until Ollama answers.
          logger.warn(`[memory] Ollama not reachable at ${ollamaUrl} — keyword search only; will retry until it's up.`);
          return { providerName: "ollama", model: targetModel, degraded: true };
        }
      } catch (ollamaErr) {
        logger.warn(`[memory] Ollama check failed: ${(ollamaErr as Error).message} — keyword search only; will retry.`);
        return { providerName: "ollama", model: targetModel, degraded: true };
      }
    }

    const apiKey = await embeddingApiKey(embProvider, config, secretsStore);
    const provider = createEmbeddingProvider({ provider: embProvider, apiKey, model: resolvedEmbModel });
    await memoryIndex.setEmbeddingProvider(provider);
    // Share the same provider with anyone else that needs embeddings (protocol
    // dedup, future similar) — single warm-up cost, single source of truth on
    // the user's configured choice.
    const { setEmbeddingProviderSingleton } = await import("../embedding-singleton.js");
    const { registerLocalOnlyTeardown } = await import("../local-only-policy.js");
    setEmbeddingProviderSingleton(provider);
    registerLocalOnlyTeardown("embeddings", async () => {
      const { LocalEmbeddings } = await import("../embedding-providers/index.js");
      const local = new LocalEmbeddings();
      await memoryIndex.setEmbeddingProvider(local);
      setEmbeddingProviderSingleton(local);
    });
    logger.info(`[memory] Embedding provider: ${provider.name}/${provider.model} (${provider.dimensions}d)${degraded ? " [degraded]" : ""}`);

    if (provider.name !== "local") {
      void provider.embed("warmup").catch(() => {});
      logger.info(`[memory] Embedding pre-warm fired (${provider.name})`);
    }
    return { providerName: provider.name, model: provider.model, degraded };
  } catch (e) {
    logger.warn(`[memory] Embedding provider not available: ${(e as Error).message} — keyword search only`);
    return { providerName: "none", model: "", degraded: true };
  }
}

/**
 * Re-run an embedding init until it reports non-degraded, with bounded backoff.
 * The boot warmer uses this so an Ollama that's unreachable at boot (saturated
 * box) self-heals instead of leaving memory stuck on keyword search until a
 * manual /api/memory/reinit. Caller-side on purpose — the one-shot reinit route
 * must NOT inherit the retry. `sleep` is injectable for tests.
 */
export async function warmEmbeddingsWithRetry(
  initOnce: () => Promise<{ degraded: boolean }>,
  opts: { delaysMs: number[]; sleep?: (ms: number) => Promise<void>; onGiveUp?: (attempts: number) => void },
): Promise<{ attempts: number; degraded: boolean }> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  for (let attempt = 1; ; attempt++) {
    const { degraded } = await initOnce();
    if (!degraded) return { attempts: attempt, degraded: false };
    if (attempt > opts.delaysMs.length) { opts.onGiveUp?.(attempt); return { attempts: attempt, degraded: true }; }
    await sleep(opts.delaysMs[attempt - 1]);
  }
}

/**
 * Prove the Windows shell cage now, not on the first ask: the proof took ~25 s
 * on a fresh PC and every shell spawn waits for it. Each time a proof lands the
 * sandbox status is re-broadcast, so an open Settings page leaves its
 * "checking" state, and the sandbox user's grants start over in the
 * background: no spawn makes them (on the event loop that froze the server
 * for as long as the workspace took to stamp), and the proof after a
 * reinstall is what retries a grant that failed.
 */
export async function startWindowsCageProof(): Promise<void> {
  const [sandbox, grants, { broadcastAll }] = await Promise.all([import("../sandbox/index.js"), import("../sandbox/win-cage-grants.js"), import("../chat-ws/index.js")]);
  sandbox.startSandboxProof(() => {
    const status = sandbox.getSandboxStatus();
    grants.restartWinCageGrants(status.effectiveMode === "guarded");
    broadcastAll({ type: "settings_changed", settings: { sandbox: status } });
  });
}

export async function bootstrapServices(config: LAXConfig): Promise<BootstrappedServices> {
  // Process-wide event-loop stall detector. Armed FIRST so it also covers
  // boot — the 90-110s freezes seen in production logged nothing at all,
  // because a blocked loop cannot log. See event-loop-sentinel.ts.
  startEventLoopSentinel();
  startHeapGrowthWatch();
  const _bsT = (name: string) => {
    const t = Date.now();
    return () => {
      const dt = Date.now() - t;
      if (dt > 100) logger.info(`[boot-phase] ${name} ${dt}ms`);
    };
  };
  let _t = _bsT("SecurityLayer+hookEngine");
  setServerPort(String(config.port || 7007));
  SecurityLayer._selfPort = String(config.port || 7007);
  const security = new SecurityLayer(config.workspace);
  import("../hooks/hook-engine.js").then(({ initHookEngine }) => initHookEngine(security)).catch(() => {});
  // Run the legacy ~/.lax/skills/ → ~/.lax/protocols/imported/ migration once
  // and warm the bundled-protocol cache. Async + .catch so a parse failure
  // never blocks server boot.
  import("../protocols/loader.js").then(({ bootProtocolsLayer, loadBundledProtocols }) => {
    bootProtocolsLayer();
    const n = loadBundledProtocols().length;
    if (n > 0) logger.info(`[protocols] ${n} bundled protocol(s) loaded`);
  }).catch((e) => logger.warn(`[protocols] init failed: ${(e as Error).message}`));
  _t();
  _t = _bsT("dirs+toolPolicy+rbac");
  const publicDir = join(platformRoot(), "public");
  const dataDir = getLaxDir();
  for (const d of ["apps", "images", "videos", "missions"]) mkdirSync(join(resolve(config.workspace), d), { recursive: true });
  mkdirSync(join(dataDir, "uploads"), { recursive: true });
  const toolPolicy = installedToolPolicy(dataDir);
  const rbac = new RBACManager(dataDir, config.authToken);
  setInternalAgentToken(rbac.getInternalAgentToken());
  setCommandedAgentToken(rbac.getCommandedAgentToken());
  setBrowserAuthContext(config.authToken, String(config.port));
  _t();
  // Wire LAX's shared pre-dispatch chain into AriKernel's tool executors so
  // any direct executor invocation (outside the chat-path's no-op observer
  // setup) still hits security + tool-policy. Closes F3 in DRY-AUDIT.md.
  //
  // FAIL-CLOSED: AriKernel is a defense layer. If the gate can't wire, tool
  // calls would bypass security + policy silently — exactly the failure mode
  // a defense layer must not have. Halt boot instead so the operator notices.
  _t = _bsT("wireAriPreDispatch");
  try {
    const { wireAriPreDispatch } = await import("./bootstrap-ari-gate.js");
    wireAriPreDispatch(security, toolPolicy);
  } catch (e) {
    logger.error(`[ari-gate] wire failed — refusing to boot without security gate: ${(e as Error).message}`);
    throw new Error(`AriKernel pre-dispatch gate failed to wire: ${(e as Error).message}`);
  }
  _t();
  // A chat may write in the scratch checkouts it makes (the scratch_checkout tool).
  wireScratchCheckoutAccess(security);

  const secretsStoreRef: { value: SecretsStore | null } = { value: null };
  _t = _bsT("agentSync+sessionStore");
  const agentSync = new AgentSync(dataDir, () => secretsStoreRef.value?.get("GITHUB_SYNC_TOKEN"));
  const sessionStore = new SessionStore(dataDir);
  seedSessionProjects(sessionStore.list());
  _t();
  _t = _bsT("MemoryIndex");
  const memoryIndex = new MemoryIndex(dataDir);
  agentSync.onSessionsPulled = (ids) => adoptPulledSessions(ids, { sessionStore, memoryIndex });
  _t();
  _t = _bsT("MemoryManager+personalityFiles");
  const memoryManager = new MemoryManager(memoryIndex);
  ensurePersonalityFiles(join(dataDir, "memory"));
  _t();
  _t = _bsT("SecretsStore");
  const secretsStore = new SecretsStore(dataDir);
  secretsStoreRef.value = secretsStore;
  const { setSecretsStoreSingleton } = await import("../secrets.js");
  setSecretsStoreSingleton(secretsStore);
  if (secretsStore.destinationSeedPending) {
    const { seedConnectorDestinationApprovals } = await import("../routes/connector-destination-seed.js");
    const seeded = seedConnectorDestinationApprovals(secretsStore);
    secretsStore.markDestinationSeedDone();
    logger.info(`[secrets] destination approvals: carried over ${seeded} connector binding(s) from the version-1 vault`);
  }
  _t();

  // Background, NOT awaited — the Ollama tags-check + model pull here can take
  // 15-60s on a cold/slow Ollama and was blocking port-listening for the whole
  // time (the #1 boot-time cost on a loaded box). memoryIndex is null-safe on
  // its provider (every embed path guards `if (embeddingProvider)`), so until
  // this resolves memory retrieval degrades to FTS instead of stalling boot. A
  // sibling of the fire-and-forget warmers below. Retries until non-degraded so
  // an Ollama that's unreachable at boot self-heals instead of leaving memory on
  // keyword search until a manual /api/memory/reinit.
  {
    const t = Date.now();
    void warmEmbeddingsWithRetry(
      () => initOrRefreshEmbeddingProvider({ config, dataDir, secretsStore, memoryIndex }),
      {
        delaysMs: [10_000, 15_000, 20_000, 30_000, 30_000, 60_000, 60_000],
        onGiveUp: (n) => logger.warn(`[memory] embeddings still degraded after ${n} attempts — keyword search only until Ollama is up or /api/memory/reinit`),
      },
    )
      .then((r) => logger.info(`[boot-phase] initOrRefreshEmbeddingProvider ${Date.now() - t}ms (background, ${r.attempts} attempt(s)${r.degraded ? ", still degraded" : ""})`))
      .catch((e) => logger.warn(`[memory] embedding bootstrap failed (background): ${(e as Error).message}`));
  }

  import("../tools/image-tools/index.js").then(m => m.initImageTools?.(secretsStore)).catch(() => {});

  // Warm the provider-list model caches so the first /api/providers hit (chat
  // status bar on app load) renders the model dropdowns from cache instead of
  // blocking on a live Ollama /api/tags fetch + ollama.com cloud round-trip.
  // Periodic refresh keeps them current; unref so it never holds the process
  // open. See src/ollama-cloud.ts for the cache pair.
  import("../ollama-cloud.js").then(({ refreshLocalOllama, refreshCloudOllama }) => {
    const cloudUrl = config.ollamaCloudUrl;
    const ollamaUrl = config.ollamaUrl;
    const warm = () => {
      void refreshLocalOllama(ollamaUrl).catch(() => {});
      if (secretsStore.has("OLLAMA_CLOUD_API_KEY")) {
        void refreshCloudOllama(secretsStore, cloudUrl).catch(() => {});
      }
    };
    warm();
    setInterval(warm, 60_000).unref();
  }).catch(() => {});

  // Warm the key-based providers' own model lists (Anthropic / OpenAI / Gemini
  // / xAI / Cerebras / custom list-models endpoints) so the picker shows a
  // model the provider released after this build. Refreshed on a key save via
  // the secrets listener and on the catalog TTL; never fetched on the
  // provider-list path. See src/providers/model-catalog.ts.
  import("../providers/model-catalog.js").then(({ warmProviderCatalogs, CATALOG_TTL_MS }) => {
    warmProviderCatalogs(secretsStore);
    setInterval(() => warmProviderCatalogs(secretsStore), CATALOG_TTL_MS).unref();
  }).catch(() => {});

  // Warm the local-runtime sweep (Ollama + LM Studio/vLLM/llama.cpp on
  // their known loopback ports + manual adds) on the same cadence, so the
  // picker and per-turn context-window lookups read a warm cache. Cache
  // replacement schedules persisted certification restoration after discovery;
  // neither that identity validation nor this refresh is awaited by boot.
  //
  // Open pages hear when what a sweep found changes (chat-ws-handler-misc.js
  // re-reads /api/providers), so the picker shows local models the moment a
  // sweep finds them. It used to learn only on the user's next provider switch:
  // a boot that missed Ollama left "Local Models" off the picker until then
  // (2026-11-03).
  import("../local-runtimes/index.js").then(({ refreshLocalRuntimes, onLocalRuntimeSetChanged }) => {
    onLocalRuntimeSetChanged((ids) => void import("../chat-ws/index.js")
      .then(({ broadcastAll }) => broadcastAll({ type: "settings_changed", settings: { localRuntimesFound: ids } }))
      .catch(() => {}));
    const warmRuntimes = () => void refreshLocalRuntimes().catch(() => {});
    warmRuntimes();
    setInterval(warmRuntimes, 60_000).unref();
  }).catch(() => {});

  // Open tabs re-read who is working on what when it changes (routes/agents/work-claims.ts).
  void import("../routes/agents/work-claims.js").then((m) => m.wireWorkClaimsBroadcast()).catch(() => {});

  startWindowsCageProof().catch((e) => logger.warn(`[sandbox] cage proof start failed: ${(e as Error).message}`));

  // Index every chat project's documents and keep them current, so a project
  // chat can search them (memory/project-docs/).
  Promise.all([import("../memory/project-docs/service.js"), import("../agent-store/index.js")])
    .then(([{ startProjectDocsIndex }, { ProjectStore }]) => startProjectDocsIndex(memoryIndex, () => ProjectStore.getInstance().list()))
    .catch((e) => logger.warn(`[project-docs] start failed: ${(e as Error).message}`));

  _t = _bsT("CronService+IntegrationRegistry");
  const cronService = new CronService(dataDir);
  const integrations = new IntegrationRegistry(dataDir, secretsStore);
  // What a personal agent's connector switches list (integrations/connectors.ts).
  setActiveIntegrationRegistry(integrations);
  _t();

  function loadSavedSettings() {
    return loadSettings();
  }

  return { security, publicDir, dataDir, toolPolicy, rbac, agentSync, sessionStore, memoryIndex, memoryManager, secretsStore, cronService, integrations, loadSavedSettings };
}
