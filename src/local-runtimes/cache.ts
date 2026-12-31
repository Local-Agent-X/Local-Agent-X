/**
 * Module cache of discovered local runtimes + sync getters for hot paths.
 *
 * Mirrors ollama-cloud.ts's display-cache discipline: the providers-list
 * route and per-turn lookups read the cache synchronously and NEVER block
 * on a network sweep; refreshLocalRuntimes() is fired by bootstrap at
 * startup and by routes on cold/stale hits.
 */
import { candidateEndpoints } from "./endpoints.js";
import { discoverLocalRuntimes } from "./discovery.js";
import { maybeAutostartLmStudio } from "./lmstudio-autostart.js";
import { restorePublishedCertifications } from "./certification-runner.js";
import type { LocalModel, LocalRuntimeInfo } from "./types.js";
import { classifyModel, type ModelTier } from "../model-tiers.js";
import { modelDeclaredContextWindow } from "./model-profile.js";
import { noteRuntimeDeclarations } from "./runtime-declared.js";
import { appliedContext } from "./context-sizing.js";
import { maxToolsForTier } from "../tools/tier-tool-set.js";
import { getToolsVerified, hasNoTools } from "../providers/model-capabilities-store.js";
import { isLocalModelQualificationBoot } from "../qualification-boot.js";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createLogger } from "../logger.js";

const logger = createLogger("local-runtimes.cache");

export interface LocalModelCapabilityProfile {
  runtimeId: string | null;
  baseURL: string;
  model: string;
  tier: ModelTier;
  maxTools: number;
  contextWindow: number | null;
  tools: {
    advertised: boolean | null;
    verified: boolean | null;
    rejectsTools: boolean;
  };
}

/** Display-path staleness bound — same spirit as ollama-cloud's 60s TTL. */
const STALE_AFTER_MS = 60_000;

let cache: LocalRuntimeInfo[] | null = null;
/** The runtime each model was last seen on, kept when the runtime stops. */
const lastServedBy = new Map<string, LocalRuntimeInfo>();
let refreshedAt = 0;

// ── Change notification (mirror seam) ──────────────────────────────────────
//
// The egress worker thread (browser/egress-worker.ts) cannot see this module's
// cache — worker_threads get their own module instances — so its host mirrors
// the discovered-runtime set to it (the loopback-port egress carve-out reads
// this cache via security-config.ts localRuntimeLoopbackPorts). Every cache
// replacement notifies with the post-update snapshot (null = invalidated).
type LocalRuntimesChangeListener = (runtimes: readonly LocalRuntimeInfo[] | null) => void;
const runtimeListeners = new Set<LocalRuntimesChangeListener>();

/**
 * Subscribe to discovered-runtime cache changes. Replays the current snapshot
 * synchronously on subscribe (so a late subscriber — e.g. a restarted
 * egress-worker mirror — starts from the full current state), then fires after
 * every cache replacement. Returns an unsubscribe.
 */
export function subscribeLocalRuntimeChanges(cb: LocalRuntimesChangeListener): () => void {
  runtimeListeners.add(cb);
  cb(cache);
  return () => { runtimeListeners.delete(cb); };
}

/**
 * Subscribe to changes in WHAT the sweeps found (runtime ids and their model
 * ids), not to every cache replacement: a 60 s sweep that finds the same set
 * calls nothing. The server tells open pages through this, so a picker shows
 * local models the moment a sweep finds them (server/bootstrap-services.ts).
 */
export function onLocalRuntimeSetChanged(cb: (runtimeIds: string[]) => void): () => void {
  let last: string | null = null;
  return subscribeLocalRuntimeChanges((runtimes) => {
    if (!runtimes) return;
    const found = runtimes.map((r) => `${r.id}=${r.models.map((m) => m.id).join("|")}`).sort().join(",");
    if (found === last) return;
    last = found;
    cb(runtimes.map((r) => r.id));
  });
}

function notifyLocalRuntimesChanged(): void {
  noteRuntimeDeclarations(cache);
  for (const cb of runtimeListeners) cb(cache);
}
let inflight: Promise<LocalRuntimeInfo[]> | null = null;
let restoreEpoch = 0;
let pendingRestore: { runtimes: LocalRuntimeInfo[]; epoch: number } | null = null;
let restoreWorker: Promise<void> | null = null;
let restoredSnapshot: LocalRuntimeInfo[] | null = null;

function scheduleCertificationRestore(runtimes: LocalRuntimeInfo[]): void {
  pendingRestore = { runtimes, epoch: restoreEpoch };
  if (restoreWorker) return;
  restoreWorker = (async () => {
    while (pendingRestore) {
      const job = pendingRestore;
      pendingRestore = null;
      try {
        await restorePublishedCertifications(job.runtimes, restoredSnapshot);
        if (job.epoch === restoreEpoch) restoredSnapshot = job.runtimes;
      } catch {
        if (job.epoch === restoreEpoch) restoredSnapshot = null;
      }
    }
  })().finally(() => { restoreWorker = null; });
}

// A sweep that could not judge an endpoint (its probe got no answer before its
// deadline, discovery.ts) asks again this soon rather than at the next 60 s
// sweep, this many times in a row. At every boot the event loop is too busy for
// an answer in time: the first sweep found no Ollama in 4.3 s, and the picker
// showed no local models for a minute (2026-11-03).
const INCONCLUSIVE_RESWEEP_MS = 5_000;
const INCONCLUSIVE_RESWEEPS = 12;
let inconclusiveStreak = 0;
let resweepTimer: ReturnType<typeof setTimeout> | null = null;
let lastSweepInconclusive = false;

function resweepSoonIf(inconclusive: boolean): void {
  lastSweepInconclusive = inconclusive;
  if (!inconclusive) { inconclusiveStreak = 0; return; }
  if (resweepTimer || inconclusiveStreak >= INCONCLUSIVE_RESWEEPS) return;
  inconclusiveStreak += 1;
  resweepTimer = setTimeout(() => {
    resweepTimer = null;
    void refreshLocalRuntimes().catch(() => {});
  }, INCONCLUSIVE_RESWEEP_MS);
  resweepTimer.unref?.();
}

/** What the sweeps have found, as runtime id and model count: logged when it
 *  changes, so a boot that misses a runtime says how fast it decided that. */
let lastSweepSignature: string | null = null;

function logSweepIfChanged(found: readonly LocalRuntimeInfo[], inconclusive: readonly string[], elapsedMs: number): void {
  const signature = found.map((r) => `${r.id} (${r.models.length} models)`).sort().join(", ") || "none";
  if (signature === lastSweepSignature && inconclusive.length === 0) return;
  lastSweepSignature = signature;
  const unsure = inconclusive.length ? `; could not judge ${inconclusive.join(", ")}, asking again in ${INCONCLUSIVE_RESWEEP_MS / 1000}s` : "";
  logger.info(`[local-runtimes] sweep found ${signature} in ${elapsedMs}ms${unsure}`);
}

/** Re-sweep and replace the cache. Coalesces concurrent callers. An endpoint
 *  the sweep could not judge keeps the entry the last sweep found for it. */
export async function refreshLocalRuntimes(): Promise<LocalRuntimeInfo[]> {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const startedAt = Date.now();
      let sweep = await discoverLocalRuntimes(candidateEndpoints());
      // LM Studio app running with its API server toggled off is invisible
      // to the sweep; flip the server on (gated + throttled inside) and
      // re-sweep once so its models land in THIS refresh, not the next.
      if (!isLocalModelQualificationBoot() && await maybeAutostartLmStudio(sweep.runtimes)) {
        sweep = await discoverLocalRuntimes(candidateEndpoints());
      }
      const kept = (cache ?? []).filter((r) =>
        sweep.inconclusive.includes(r.endpoint.baseUrl) && !sweep.runtimes.some((f) => f.id === r.id));
      const found = [...sweep.runtimes, ...kept];
      cache = found;
      for (const rt of found) for (const m of rt.models) if (getRuntimeForModel(m.id) === rt) lastServedBy.set(m.id, rt);
      refreshedAt = Date.now();
      notifyLocalRuntimesChanged();
      scheduleCertificationRestore(found);
      resweepSoonIf(sweep.inconclusive.length > 0);
      logSweepIfChanged(found, sweep.inconclusive, Date.now() - startedAt);
      return found;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** True until a sweep has judged every endpoint: never swept yet, or the last
 *  sweep could not tell whether a runtime is there. The picker keeps asking
 *  while this holds instead of reading "no local models" as settled. */
export function localRuntimesSettling(): boolean {
  return cache === null || lastSweepInconclusive;
}

/** Sync snapshot for display paths. null = never populated (fire a refresh). */
export function getLocalRuntimes(): LocalRuntimeInfo[] | null {
  return cache;
}

export function localRuntimesStale(): boolean {
  return cache === null || Date.now() - refreshedAt > STALE_AFTER_MS;
}

export function getLocalRuntimeById(id: string): LocalRuntimeInfo | null {
  return cache?.find((r) => r.id === id) ?? null;
}

/** Find the runtime currently serving `model`, preferring an exact id. */
export function getRuntimeForModel(model: string): LocalRuntimeInfo | null {
  return cache?.find((r) => r.models.some((m) => m.id === model)) ?? null;
}

/** The runtime serving `model`, or the last one that did since the app
 *  started: the one to name when its server has stopped and a sweep has
 *  already dropped it. Never a target to send to. */
export function lastRuntimeServing(model: string): LocalRuntimeInfo | null {
  return getRuntimeForModel(model) ?? lastServedBy.get(model) ?? null;
}

/**
 * The model as discovered, with contextWindow replaced by the size LAX
 * applies to its chat requests when context-sizing.ts has decided one. That
 * is the window the model RUNS at from the next request on, whatever /api/ps
 * showed at sweep time, so preflight, compaction, the meter and failover all
 * size against it (resolveContextWindow reads this).
 */
export function getLocalModel(chatBaseUrl: string, model: string): LocalModel | null {
  const rt = cache?.find((r) => r.chatBaseUrl === chatBaseUrl);
  const found = rt?.models.find((m) => m.id === model) ?? null;
  if (!rt || !found || rt.kind !== "ollama") return found;
  const applied = appliedContext(rt.endpoint.baseUrl, model);
  return applied === undefined ? found : { ...found, contextWindow: applied };
}

/** The endpoint ROOT of the discovered Ollama runtime whose OpenAI-compat chat
 *  base is `chatBaseUrl`, or null when that base is anything else (LM Studio,
 *  vLLM, Ollama Cloud, an undiscovered config URL). The chat transport rides
 *  Ollama's native /api/chat only for a runtime positively identified here. */
export function ollamaNativeRootForChatBase(chatBaseUrl: string | undefined): string | null {
  if (!chatBaseUrl) return null;
  const rt = cache?.find((r) => r.chatBaseUrl === chatBaseUrl);
  return rt?.kind === "ollama" ? rt.endpoint.baseUrl.replace(/\/+$/, "") : null;
}

/**
 * The REAL context window for a local model, or null when unknown.
 * Callers must fall through to their own defaults on null — this module
 * never substitutes an optimistic guess.
 */
export function getLocalContextWindow(chatBaseUrl: string, model: string): number | null {
  return getLocalModel(chatBaseUrl, model)?.contextWindow ?? null;
}

/**
 * The window a local model will run at, and where the number came from — the
 * one local answer behind resolveContextWindow (preflight, compaction, the
 * meter, failover) and the capability profile (the prompt degrader), so the
 * prompt and the history are never sized against two different windows.
 *
 *   "probed"   the runtime's report, or the size LAX applies (getLocalModel)
 *   "declared" no report yet: the declared model profile's measured window.
 *              On Ollama the served window only exists in /api/ps once the
 *              model is LOADED, and the first request of a session is what
 *              loads it — so that turn used to size its prompt against the
 *              8,192-token unknown-window floor and shed 16 of 30 sections,
 *              while every later turn got the full prompt (op-outcomes, 27B,
 *              2026-09-22: turn 1 at 23.6k chars, turn 2 at 68.6k). It is
 *              still a guess about THIS install, so nothing refuses on it.
 *   null       neither: the caller's floor applies.
 */
export function localModelWindow(
  chatBaseUrl: string,
  model: string,
): { tokens: number; provenance: "probed" | "declared" } | null {
  const reported = getLocalModel(chatBaseUrl, model)?.contextWindow;
  if (reported != null) return { tokens: reported, provenance: "probed" };
  const declared = modelDeclaredContextWindow(model);
  return declared != null ? { tokens: declared, provenance: "declared" } : null;
}

/**
 * Deterministic capability snapshot for one local endpoint/model pair.
 * Derives from the discovery cache, canonical tier classifier, and persistent
 * capability store on every read; it owns no facts and cannot drift from them.
 */
export function getLocalModelCapabilityProfile(
  chatBaseUrl: string,
  model: string,
): LocalModelCapabilityProfile {
  const runtime = cache?.find((r) => r.chatBaseUrl === chatBaseUrl) ?? null;
  const localModel = getLocalModel(chatBaseUrl, model);
  const tier = classifyModel(model);
  return {
    runtimeId: runtime?.id ?? null,
    baseURL: chatBaseUrl,
    model,
    tier,
    maxTools: maxToolsForTier(tier),
    // The same window compaction and preflight size against (localModelWindow).
    contextWindow: localModelWindow(chatBaseUrl, model)?.tokens ?? null,
    tools: {
      advertised: localModel?.tools ?? null,
      verified: getToolsVerified(chatBaseUrl, model)?.ok ?? null,
      rejectsTools: hasNoTools(chatBaseUrl, model),
    },
  };
}

/**
 * Re-probe ONE model's window when discovery recorded it as unknown.
 *
 * listModels reports contextWindow: null and probeModel fills it in — but on
 * Ollama the real served window only exists in /api/ps once the model is
 * LOADED, and a model is usually not loaded when the sweep runs. The null was
 * then frozen for the life of the cache entry: nothing re-probes a model whose
 * window is unknown, so callers fell back to the 8,192 floor for the whole
 * session while the model was actually serving 65,536 (observed 2026-09-08,
 * qwen3.6:27b — the UI read "246% context 20K / 8K"). It corrected only if an
 * unrelated sweep happened to land while the model was loaded, which is a race,
 * not a mechanism.
 *
 * Cheap and self-limiting: only fires while the window is unknown, coalesces
 * concurrent callers per model, and never overwrites a window we already know.
 */
const reprobeInflight = new Map<string, Promise<number | null>>();

export async function reprobeLocalModelWindow(
  chatBaseUrl: string,
  model: string,
): Promise<number | null> {
  const known = getLocalModel(chatBaseUrl, model);
  if (!known) return null;
  if (known.contextWindow !== null) return known.contextWindow;

  const key = `${chatBaseUrl}|${model}`;
  const existing = reprobeInflight.get(key);
  if (existing) return existing;

  const runtime = cache?.find((r) => r.chatBaseUrl === chatBaseUrl) ?? null;
  if (!runtime) return null;

  const run = (async (): Promise<number | null> => {
    const { LOCAL_RUNTIME_PROBES } = await import("./probes.js");
    const probe = LOCAL_RUNTIME_PROBES.find((p) => p.kind === runtime.kind);
    if (!probe) return null;
    let probed: Partial<LocalModel>;
    try {
      probed = await probe.probeModel(runtime.endpoint, model);
    } catch {
      return null;
    }
    const window = probed.contextWindow ?? null;
    if (window === null) return null;
    // Merge into the live entry rather than replacing the cache: a concurrent
    // full refresh must win, and every other field stays as discovery left it.
    const entry = cache?.find((r) => r.chatBaseUrl === chatBaseUrl)?.models.find((m) => m.id === model);
    if (entry && entry.contextWindow === null) {
      entry.contextWindow = window;
      if (probed.tools !== undefined && entry.tools === null) entry.tools = probed.tools;
      notifyLocalRuntimesChanged();
    }
    return window;
  })().finally(() => { reprobeInflight.delete(key); });

  reprobeInflight.set(key, run);
  return run;
}

/** Test seam + settings-change hook: drop the cache. */
export function invalidateLocalRuntimes(): void {
  cache = null;
  lastServedBy.clear();
  refreshedAt = 0;
  lastSweepInconclusive = false;
  lastSweepSignature = null;
  inconclusiveStreak = 0;
  if (resweepTimer) { clearTimeout(resweepTimer); resweepTimer = null; }
  restoreEpoch += 1;
  pendingRestore = null;
  restoredSnapshot = null;
  notifyLocalRuntimesChanged();
}

export function restoreProjectedLocalRuntime(path: string): void {
  if (!isAbsolute(path)) throw new Error("projected local runtime path must be absolute");
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) {
    throw new Error("projected local runtime must be a bounded regular file");
  }
  const runtime = parseProjectedRuntime(JSON.parse(readFileSync(path, "utf8")));
  cache = [runtime];
  refreshedAt = Date.now();
  notifyLocalRuntimesChanged();
}

function parseProjectedRuntime(value: unknown): LocalRuntimeInfo {
  const runtime = value as Partial<LocalRuntimeInfo> | null;
  if (!runtime || !["ollama", "openai-compat"].includes(runtime.kind ?? "")
    || typeof runtime.id !== "string" || !runtime.id
    || typeof runtime.label !== "string" || !runtime.label
    || !runtime.endpoint || !["auto", "manual"].includes(runtime.endpoint.origin)
    || typeof runtime.endpoint.baseUrl !== "string"
    || typeof runtime.chatBaseUrl !== "string" || !Array.isArray(runtime.models)
    || runtime.models.length > 10_000 || !Number.isFinite(runtime.refreshedAt)
    || runtime.models.some(model => !model || typeof model.id !== "string" || !model.id
      || (model.contextWindow !== null && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow < 1))
      || (model.tools !== null && typeof model.tools !== "boolean"))) {
    throw new Error("projected local runtime is invalid");
  }
  return runtime as LocalRuntimeInfo;
}
