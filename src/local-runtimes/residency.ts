/**
 * Model residency + background warm-up for the local Ollama-native runtime.
 *
 * Why: the first /api/generate after idle pays the model cold-load INSIDE the
 * caller's timeout — 16.5s observed on this box (2026-07) against classifier
 * wallclocks of 3s. The caller burns its whole budget on a load whose result
 * it never sees, and may pay it again next turn. The honest primitives:
 *
 *   isModelResident() — ask the runtime what is actually loaded (/api/ps) so
 *     short-budget callers can skip a call that cannot succeed in time.
 *   warmModel()       — fire-and-forget load with keep_alive so the NEXT
 *     call runs hot.
 *   isServingChat()   — is a chat request to the model in flight right now,
 *     so a short-budget call would only wait in the runtime's queue.
 *
 * Deliberately config-blind: callers pass the baseUrl they would have
 * dispatched to. Consumers: the classifier cold-skip (classify-with-llm.ts);
 * chat-side pre-warm rides the same helpers.
 */
import { createLogger } from "../logger.js";
import { ollamaModelKey } from "./context-sizing-core.js";
import { appliedContext } from "./context-sizing.js";
import { settledContext } from "./context-sizing-tenants.js";
import { lockModelTables, releaseModelTables } from "./table-lock.js";

const logger = createLogger("local-runtimes");

const PS_TIMEOUT_MS = 2_000;
// Generous on purpose: the warm request's entire job is to sit through the
// cold load (16.5s observed; bigger models slower). Aborting mid-load risks
// cancelling the very load we asked for, and the promise is detached — a
// pending warm costs the caller nothing. This cap only bounds a hung socket.
const WARM_TIMEOUT_MS = 60_000;
// How long an unsized warm waits for the context decision before it fires at
// the runtime default anyway; a decision reads /api/show and nvidia-smi once.
const WARM_DECISION_WAIT_MS = 5_000;

/** How long the runtime holds a model in memory after a call. One knob,
 *  shared with callOllama's keep_alive, so warmed and real calls extend the
 *  same residency window instead of drifting. */
export const MODEL_KEEP_ALIVE = "30m";

/**
 * Is `model` loaded in memory on the runtime at `baseUrl`?
 *   true  — /api/ps lists it.
 *   false — /api/ps answered and it is not there. (Note: /api/ps cannot
 *           distinguish "installed but cold" from "not installed at all".)
 *   null  — cannot tell (unreachable, timeout, non-OK, malformed). Callers
 *           MUST treat null as "proceed as before", never as cold. Never
 *           throws.
 * `timeoutMs` bounds the probe (default 2s). Callers running under a tight
 * wallclock pass a slice of their own budget so a hung /api/ps socket can
 * never cost more than the call it was trying to save.
 */
export async function isModelResident(
  baseUrl: string,
  model: string,
  timeoutMs: number = PS_TIMEOUT_MS,
  redirect?: "follow" | "error" | "manual",
): Promise<boolean | null> {
  const loaded = await loadedModel(baseUrl, model, timeoutMs, redirect);
  return loaded === null ? null : loaded !== false;
}

/** The /api/ps row for `model`: its served context when loaded (null if the
 *  runtime didn't report one), false when not loaded, null when unknowable. */
/** One background dispatch asks /api/ps twice — once for the cold-skip check,
 *  again inside dispatchNumCtx to size the call. The answer cannot change in
 *  the microseconds between them, so the second read is pure latency and an
 *  extra round trip the caller's wallclock pays for (it also broke the exact
 *  request sequence test/local-background-target-routing.test.ts pins). Cached
 *  per (baseUrl, redirect) for one call's worth of time, and dropped the moment
 *  a warm changes what is loaded. */
const PS_CACHE_MS = 1_000;
const psCache = new Map<string, { at: number; rows: unknown[] | null }>();

function invalidateResidencyCache(baseUrl: string): void {
  const base = baseUrl.replace(/\/+$/, "");
  for (const key of psCache.keys()) if (key.startsWith(`${base}|`)) psCache.delete(key);
}

/** Test-only: drop every cached probe. Production invalidation is per-warm
 *  (above) plus the 1s expiry; a test that scripts several different /api/ps
 *  answers in the same millisecond needs the slate cleared between them. */
export function _resetResidencyCache(): void {
  psCache.clear();
}

async function psRows(
  baseUrl: string,
  timeoutMs: number,
  redirect?: "follow" | "error" | "manual",
): Promise<unknown[] | null> {
  const base = baseUrl.replace(/\/+$/, "");
  const key = `${base}|${redirect ?? "follow"}`;
  const hit = psCache.get(key);
  if (hit && Date.now() - hit.at < PS_CACHE_MS) return hit.rows;
  const res = await fetch(`${base}/api/ps`, {
    signal: AbortSignal.timeout(timeoutMs),
    ...(redirect ? { redirect } : {}),
  });
  let rows: unknown[] | null = null;
  if (res.ok) {
    const data: unknown = await res.json();
    const models = data && typeof data === "object" ? (data as { models?: unknown }).models : null;
    rows = Array.isArray(models) ? models : null;
  }
  psCache.set(key, { at: Date.now(), rows });
  return rows;
}

async function loadedModel(
  baseUrl: string,
  model: string,
  timeoutMs: number,
  redirect?: "follow" | "error" | "manual",
): Promise<{ contextLength: number | null } | false | null> {
  try {
    const models = await psRows(baseUrl, timeoutMs, redirect);
    if (models === null) return null;
    const wanted = ollamaModelKey(model);
    for (const m of models) {
      if (!m || typeof m !== "object") continue;
      const row = m as { name?: unknown; model?: unknown; context_length?: unknown };
      const matches = (typeof row.name === "string" && ollamaModelKey(row.name) === wanted)
        || (typeof row.model === "string" && ollamaModelKey(row.model) === wanted);
      if (!matches) continue;
      const ctx = row.context_length;
      return { contextLength: typeof ctx === "number" && Number.isInteger(ctx) && ctx > 0 ? ctx : null };
    }
    return false;
  } catch (e) {
    logger.debug(`residency probe failed (${baseUrl}): ${(e as Error).message}`);
    return null;
  }
}

// Chat requests this process has in flight, per local model. A runtime works
// one request per loaded model at a time unless it was started with parallel
// slots, so a background call sent while a chat turn is prefilling queues
// behind it: classifiers with 2-4s budgets timed out waiting behind 30s+
// prefills on qwen3.6:27b (2026-10-14), each a wasted request in the runtime's
// queue. Keyed by model alone: chat and dispatch spell the same runtime's host
// differently (127.0.0.1 vs localhost), and two runtimes serving one model id
// at once is not a case worth a missed skip.
const servingChat = new Map<string, number>();

/** Count a chat request to `model` as in flight; the returned function ends it
 *  (idempotent, so a finally that runs twice can't drive the count negative). */
export function markServingChat(model: string): () => void {
  const key = ollamaModelKey(model);
  servingChat.set(key, (servingChat.get(key) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    lastChatEnded.set(key, Date.now());
    const left = (servingChat.get(key) ?? 1) - 1;
    if (left > 0) servingChat.set(key, left);
    else {
      servingChat.delete(key);
      for (const wake of chatIdleWaiters.splice(0)) wake();
    }
  };
}

const chatIdleWaiters: Array<() => void> = [];

/** Resolves once no chat request is streaming to `model`: a call that must
 *  run, a build judgment, waits its turn instead of skipping. */
export async function whenChatIdle(model: string, signal?: AbortSignal): Promise<void> {
  while (isServingChat(model)) {
    signal?.throwIfAborted();
    await new Promise<void>((resolve) => {
      chatIdleWaiters.push(resolve);
      signal?.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  signal?.throwIfAborted();
}

// When each model's last chat request ended: how long its conversation has
// been quiet (conversation-quiet.ts).
const lastChatEnded = new Map<string, number>();

/** When the last chat request to `model` ended, or null if none has. */
export function lastChatEndedAt(model: string): number | null {
  return lastChatEnded.get(ollamaModelKey(model)) ?? null;
}

/** True while this process has a chat request to `model` in flight. */
export function isServingChat(model: string): boolean {
  return servingChat.has(ollamaModelKey(model));
}

/**
 * Loaded-context size for single-shot dispatch calls (classifiers, background
 * extraction) to a model that isn't loaded yet. Without it Ollama's auto
 * default loads the model with min(model_max, 131072) context, and the KV cache
 * for that window dwarfs the weights — a 2GB llama3.2:3b occupied 17GB of VRAM
 * (observed 2026-08-25). 16384 is many times the largest dispatch prompt while
 * keeping the KV footprint in the hundreds of MB.
 */
export const DISPATCH_NUM_CTX = 16_384;

/** Largest model LAX treats as dispatch-sized (the classifier auto-pick cap). */
export const DISPATCH_MODEL_MAX_BYTES = 6e9;

/**
 * num_ctx for a background /api/generate (dispatch or warm) to `model`.
 *
 * Invariant: a background call never resizes a model someone is chatting with.
 * Ollama reloads a runner whenever the requested num_ctx differs from the
 * loaded one, so a fixed dispatch size reloaded the 17GB chat model at 16k
 * whenever a classifier fell back to it, and the chat preflight then refused
 * turns against the shrunken window (op-outcomes baseline 2026-09-15: six
 * reloads in four minutes, three failed runs).
 *
 *   loaded                         → its current context: the runner is reused
 *   sized by context-sizing.ts      → that applied size: the size its chat
 *                                     requests carry, so this load is the one
 *                                     chat reuses; settled first, since the
 *                                     size on file may be out of date
 *   the held chat model, or a model
 *   larger than dispatch-sized      → undefined: Ollama's default, the same
 *                                     shape an unsized chat request loads
 *   dispatch-sized, not loaded      → DISPATCH_NUM_CTX
 *
 * `sizeBytes` comes from the caller's discovery cache (unknown → not
 * dispatch-sized), so this module stays free of runtime-discovery imports.
 */
export async function dispatchNumCtx(
  baseUrl: string,
  model: string,
  sizeBytes: number | undefined,
  timeoutMs: number = PS_TIMEOUT_MS,
  redirect?: "follow" | "error" | "manual",
): Promise<number | undefined> {
  const loaded = await loadedModel(baseUrl, model, timeoutMs, redirect);
  if (loaded) return loaded.contextLength ?? undefined;
  if (appliedContext(baseUrl, model) !== undefined) return settledContext(baseUrl, model, WARM_DECISION_WAIT_MS);
  const base = baseUrl.replace(/\/+$/, "");
  if (heldChat?.key === `${base}|${model}`) return undefined;
  return typeof sizeBytes === "number" && sizeBytes > 0 && sizeBytes <= DISPATCH_MODEL_MAX_BYTES
    ? DISPATCH_NUM_CTX
    : undefined;
}

// One in-flight warm per (baseUrl, model). Every cold turn re-fires warmModel
// while the first load is still running; stacked /api/generate calls for the
// same model would just queue inside the runtime for no gain. Entries clear
// on settle so a model that idles out later can be warmed again.
const inflightWarms = new Map<string, Promise<void>>();

/**
 * Fire-and-forget: load `model` and hold it for MODEL_KEEP_ALIVE. Empty
 * prompt + stream:false is the documented warm-up shape — the runtime loads
 * the model and returns without generating. Never throws, never blocks the
 * caller. A warm is advisory — its failure is debug-noise, not a hidden
 * outage: the next REAL call still surfaces any genuine failure loudly.
 */
/**
 * Re-up cadence for the held chat model. Must beat Ollama's 5-minute default
 * keep_alive: the OpenAI-compat /v1 endpoint IGNORES a keep_alive body field
 * (verified against live Ollama 2026-08-25 — UNTIL stayed at the default),
 * so a /v1 chat request resets the model's expiry to that 5m default no
 * matter what an earlier warm asked for. Chat with a discovered Ollama now
 * rides native /api/chat carrying MODEL_KEEP_ALIVE, but the hold still
 * serves the undiscovered config.ollamaUrl path (still /v1). 4m lands inside
 * every 5m window.
 */
const CHAT_RESIDENCY_REUP_MS = 4 * 60_000;

/**
 * The hold lets go once no chat turn has used the model for this long; the
 * runtime then unloads it MODEL_KEEP_ALIVE after the last warm. With no end,
 * one local chat kept its model pinned in VRAM until the app restarted: a user
 * who moved on to a cloud model kept a 24GB qwen3.6 re-warmed every 4 minutes,
 * evicting the model a benchmark on the same GPU was using 45 times in three
 * hours (2026-10-24).
 */
export const CHAT_RESIDENCY_IDLE_MS = 30 * 60_000;

// One hold at a time, matching "the user's current local chat model". Moving
// the hold on a model switch lets the runtime evict the old model instead of
// two 17GB models fighting for VRAM — the exact thrash this exists to end.
let heldChat: { key: string; base: string; model: string; timer: ReturnType<typeof setInterval>; lastUsedAt: number } | null = null;

/**
 * Keep `model` resident on the Ollama-native runtime at `baseUrl` while chat
 * keeps using it: called on every local chat turn, each call renews the hold,
 * and it ends after CHAT_RESIDENCY_IDLE_MS without one or when it moves to
 * another model. Idempotent per (baseUrl, model); switching targets unloads
 * the previous model. Fire-and-forget like warmModel — a failed re-up is
 * debug-noise and the next real call surfaces any genuine outage.
 * Ollama-native only (rides /api/generate); OpenAI-compat-only runtimes
 * (LM Studio, vLLM) manage their own TTLs.
 */
export function holdChatModelResidency(baseUrl: string, model: string): void {
  const base = baseUrl.replace(/\/+$/, "");
  const key = `${base}|${model}`;
  if (heldChat?.key === key) {
    heldChat.lastUsedAt = Date.now();
    return;
  }
  endChatModelResidency();
  warmModel(base, model);
  const timer = setInterval(() => {
    if (heldChat && Date.now() - heldChat.lastUsedAt >= CHAT_RESIDENCY_IDLE_MS) releaseChatModelResidency();
    // Renewed at the size it runs at: the turn that needs another one asks.
    else warmModel(base, model, undefined, appliedContext(base, model));
  }, CHAT_RESIDENCY_REUP_MS);
  timer.unref?.();
  heldChat = { key, base, model, timer, lastUsedAt: Date.now() };
  void lockModelTables(base, model);
}

/**
 * A chat turn went to a different model: drop the hold and unload the held
 * model now (keep_alive 0), so its VRAM is free for whatever runs next instead
 * of sitting out the runtime's keep_alive. Fire-and-forget; no hold, no call.
 */
export function endChatModelResidency(): void {
  if (!heldChat) return;
  const { base, model } = heldChat;
  releaseChatModelResidency();
  // A running build is using it: chat lets go, the build's hold keeps it.
  if (buildHoldsModel(base, model)) return;
  invalidateResidencyCache(base);
  void fetch(`${base}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, keep_alive: 0 }),
    signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
  }).then(
    (res) => logger.debug(res.ok ? `unloaded (model=${model})` : `unload failed: HTTP ${res.status} (model=${model})`),
    (err) => logger.debug(`unload failed (model=${model}): ${err instanceof Error ? err.message : String(err)}`),
  );
}

/** Drop the current hold (model switch away from local, shutdown, tests). */
export function releaseChatModelResidency(): void {
  if (heldChat) {
    clearInterval(heldChat.timer);
    heldChat = null;
  }
  releaseModelTables();
}

/** Load `model` (see the warm-up note above). Callers may leave the promise:
 *  it never rejects. One that needs the model loaded before it sends, a build
 *  judgment, awaits it. */
export function warmModel(
  baseUrl: string,
  model: string,
  redirect?: "follow" | "error" | "manual",
  requestedNumCtx?: number,
): Promise<void> {
  // Unsized warms (the chat hold, voice, a classifier's cold-skip) load at
  // the size chat will ask for. A warm at any other size is a reload now and
  // another at the next turn: on the first cold turn of a session (live,
  // 2026-09-28) a classifier warm fired six seconds before the chat preflight
  // decided the size, loaded the 27B at the runtime default, and chat then
  // reloaded it — so an unsized warm settles the size before it fires, as the
  // turn does (settledContext).
  const base = baseUrl.replace(/\/+$/, "");
  // Concurrent unsized warms collapse into one decision; a warm that names a
  // size is its own request and is never swallowed by one still deciding.
  const key = `${base}|${model}|${redirect ?? "follow"}|${requestedNumCtx ?? appliedContext(baseUrl, model) ?? "deciding"}`;
  const inflight = inflightWarms.get(key);
  if (inflight) return inflight;
  // A warm changes what is loaded and at what context — the one event that
  // makes a cached /api/ps answer a lie.
  invalidateResidencyCache(base);
  const run = (async () => {
    try {
      // A warm given its size fires on this tick.
      const numCtx = requestedNumCtx ?? await settledContext(baseUrl, model, WARM_DECISION_WAIT_MS);
      const res = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // num_ctx (when given) sizes the LOADED context. The warm decides the
        // model's KV footprint for every call that follows it — a warm without
        // it loads Ollama's auto default (131k on this generation), whose KV
        // cache can be 8x the weights. Classifier warms pass the dispatch
        // window so the warmed shape matches the real call; the chat-residency
        // hold passes none and gets the size context-sizing applied to chat.
        body: JSON.stringify({
          model, prompt: "", stream: false, keep_alive: MODEL_KEEP_ALIVE,
          ...(numCtx !== undefined ? { options: { num_ctx: numCtx } } : {}),
        }),
        signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
        ...(redirect ? { redirect } : {}),
      });
      logger.debug(res.ok
        ? `warm completed (model=${model})`
        : `warm failed: HTTP ${res.status} (model=${model})`);
    } catch (e) {
      logger.debug(`warm failed (model=${model}): ${(e as Error).message}`);
    } finally {
      inflightWarms.delete(key);
    }
  })();
  inflightWarms.set(key, run);
  return run;
}

// ── Holding a build's local models ──
//
// A build holds the local models it uses from its start until it ends,
// pauses, halts or crashes (owner, 2026-12-14: only a long build keeps a
// model past the usual timer; a chat question left alone unloads as now).
// Both runtimes restart their idle timer on every request, so the hold is a
// re-touch every BUILD_HOLD_REUP_MS: an empty /api/generate on Ollama (loads
// or renews, no generation), a one-token request on an OpenAI-compatible
// runtime. LM Studio fixes a model's ttl when a request loads it and never
// lengthens it later, and a request's ttl does not touch a model the user
// loaded (measured 2026-12-14), so a ttl could not hold a model and hand it
// back; the re-touch does, and stops with the last build. A model the user
// loaded in LM Studio has no timer to renew and is never loaded or unloaded
// here. Servers that keep a model for their whole life (llama.cpp, vLLM)
// take the re-touch as one cheap request.

/** Under Ollama's MODEL_KEEP_ALIVE and LM Studio's shortest usual TTL. */
export const BUILD_HOLD_REUP_MS = 4 * 60_000;

export interface HeldLocalModel { kind: "ollama" | "openai-compat"; base: string; chatBaseUrl: string; model: string }

const runningBuilds = new Set<string>();
const buildModels = new Map<string, HeldLocalModel>();
let buildHoldTimer: ReturnType<typeof setInterval> | null = null;

/** A build started: the local models it uses stay loaded until it ends. */
export function beginBuildHold(buildId: string): void {
  runningBuilds.add(buildId);
}

/** A build ended, paused, halted or crashed. With no build left the
 *  re-touch stops and each model goes back to its runtime's timer. */
export function endBuildHold(buildId: string): void {
  runningBuilds.delete(buildId);
  if (runningBuilds.size) return;
  if (buildHoldTimer) clearInterval(buildHoldTimer);
  buildHoldTimer = null;
  buildModels.clear();
}

/** A local model is about to be called. While a build runs it is held. */
export function noteLocalModelInUse(target: HeldLocalModel): void {
  if (!runningBuilds.size) return;
  const t = { ...target, base: target.base.replace(/\/+$/, ""), chatBaseUrl: target.chatBaseUrl.replace(/\/+$/, "") };
  buildModels.set(`${t.base}|${t.model}`, t);
  if (buildHoldTimer) return;
  buildHoldTimer = setInterval(() => { for (const m of buildModels.values()) void touchHeldModel(m); }, BUILD_HOLD_REUP_MS);
  buildHoldTimer.unref?.();
}

/** True while a running build holds `model` at `base`. */
export function buildHoldsModel(base: string, model: string): boolean {
  return buildModels.has(`${base.replace(/\/+$/, "")}|${model}`);
}

async function touchHeldModel(m: HeldLocalModel): Promise<void> {
  if (m.kind === "ollama") return warmModel(m.base, m.model);
  const failed = await touchOpenAICompatModel(m.chatBaseUrl, m.model);
  logger.debug(failed ? `build hold renew failed (model=${m.model}): ${failed}` : `build hold renewed (model=${m.model})`);
}

/** One-token request to an OpenAI-compatible runtime: loads the model the way
 *  the runtime loads on demand (LM Studio's JIT load, whose idle timer then
 *  applies), or renews it. Returns why it failed, or null. Never throws. */
export async function touchOpenAICompatModel(chatBaseUrl: string, model: string): Promise<string | null> {
  try {
    const res = await fetch(`${chatBaseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "." }], max_tokens: 1, temperature: 0 }),
      signal: AbortSignal.timeout(WARM_TIMEOUT_MS),
    });
    return res.ok ? null : `HTTP ${res.status}`;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
