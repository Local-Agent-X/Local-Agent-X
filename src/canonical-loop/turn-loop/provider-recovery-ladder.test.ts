// The provider recovery ladder: a provider briefly down before the turn
// produced anything is waited out, on a schedule per lane, and a rate limit
// until it lifts, durably, with Stop able to end it, and never on another
// provider or model. A turn that had
// produced something is not the ladder's (adapter-throw-recovery.ts resumes it).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../../ops/types.js";
import type { Adapter, AdapterReport } from "../adapter-contract.js";
import { PROVIDER_IDS } from "../../providers/provider-ids.js";

// op-store binds its base dir at import, so the override must land first.
const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-provider-ladder-"));
process.env.LAX_DATA_DIR = dataDir;

const ladder = await import("./provider-recovery-ladder.js");
const { getProviderOutagePolicy, providerOutageBudgetMs, PROVIDER_WAIT_CAP_MS } = await import("../../ops/heartbeat.js");
const { readOp, writeOp } = await import("../../ops/op-store.js");
const { readCanonicalEvents } = await import("../store.js");
const { handleAdapterRetry, PROVIDER_WAIT_NOTICE_MS } = await import("../worker-adapter-retry.js");
const { awaitIdle, enqueueOp, pumpScheduler, resetScheduler } = await import("../scheduler.js");
const { registerAdapterForOp, resetCanonicalRuntime } = await import("../runtime.js");
const { opCancel, opSendParkedNow } = await import("../control-api.js");
const { providerErrorFields } = await import("../../provider-error.js");
const { subscribeOpStream } = await import("../control-api.js");
const { chatCoolDownLeftMs, clearRateLimitLines, RATE_LIMIT_SPACING_MS } = await import("../../rate-limit-line.js");

// Every op here runs on "test-model": one test's 429 must not hold the next one's ops in line.
beforeEach(() => clearRateLimitLines());

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };
const overloaded = { code: "transport_error", message: "Overloaded", retryable: false, statusCode: 529 };
let seq = 0;

/** An op as the worker holds it; `state` running unless a test says otherwise. */
function makeOp(lane: Op["lane"], extra: Partial<Op> = {}, state: "running" | "queued" = "running"): Op {
  const id = `op_ladder_${seq++}_${process.hrtime.bigint().toString(36)}`;
  return {
    id,
    type: "freeform",
    task: "wait out the provider",
    lane,
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000, 30_000, 120_000] },
    ownerId: "local-user",
    visibility: "private",
    status: state,
    createdAt: new Date().toISOString(),
    attemptCount: 0,
    model: "test-model",
    canonical: { state, flagValue: true, sessionId: `session-${id}` },
    contextPack: {
      task: { description: "resume", successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
      capabilities: {},
      budget: { maxIterations: 4, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
      routing: { lane },
      secrets: { allowed: [] },
    },
    ...extra,
  } as Op;
}

describe("the schedule", () => {
  it("is 15/30/60 s on the interactive lane, jittered by at most a fifth, about 2 minutes in all", () => {
    expect(getProviderOutagePolicy("interactive")).toEqual({ maxRecoveryAttempts: 3, backoffMs: [15_000, 30_000, 60_000] });
    [15_000, 30_000, 60_000].forEach((base, i) => {
      expect(ladder.providerWaitMs("interactive", i + 1, undefined, () => 0)).toBe(base * 0.8);
      expect(ladder.providerWaitMs("interactive", i + 1, undefined, () => 0.5)).toBe(base);
      expect(ladder.providerWaitMs("interactive", i + 1, undefined, () => 0.999999)).toBeLessThanOrEqual(base * 1.2);
    });
    expect(providerOutageBudgetMs("interactive")).toBe(126_000);
  });

  it("is 15/30/60/60/60/120/120/120 s on every other lane, about 10 minutes in all", () => {
    const steps = [15_000, 30_000, 60_000, 60_000, 60_000, 120_000, 120_000, 120_000];
    for (const lane of ["background", "agent", "build", "ide"] as const) {
      expect(getProviderOutagePolicy(lane)).toEqual({ maxRecoveryAttempts: 8, backoffMs: steps });
      steps.forEach((base, i) => {
        const w = ladder.providerWaitMs(lane, i + 1, undefined, Math.random);
        expect(w).toBeGreaterThanOrEqual(base * 0.8);
        expect(w).toBeLessThanOrEqual(base * 1.2);
      });
    }
    expect(steps.reduce((a, b) => a + b, 0)).toBe(585_000);
  });

  it("takes the provider's own wait as a floor under the step, and waits it in full", () => {
    const mid = () => 0.5;
    // A provider that asks for 1 s while it is down still gets 15/30/60 s.
    expect([1, 2, 3].map((attempt) => ladder.providerWaitMs("interactive", attempt, 1_000, mid))).toEqual([15_000, 30_000, 60_000]);
    expect(ladder.providerWaitMs("background", 1, 45_000, mid)).toBe(45_000);
    expect(ladder.providerWaitMs("background", 3, 45_000, mid)).toBe(60_000);
    // Cut to 2 minutes, a 5-minute wait sent every op back while the limit held (2026-12-07).
    expect(ladder.providerWaitMs("background", 1, 5 * 60_000, mid)).toBe(5 * 60_000);
    // The jittered 120 s steps stay under the cap.
    expect(ladder.providerWaitMs("background", 8, undefined, () => 0.999999)).toBe(PROVIDER_WAIT_CAP_MS);
    expect(PROVIDER_WAIT_CAP_MS).toBe(120_000);
  });

  it("counts on from the wait the op carries, and stops at the lane's last", () => {
    const op = makeOp("interactive");
    const first = ladder.planProviderWait(op, "overload", undefined, () => 0.5);
    expect(first).toEqual({ kind: "wait", plan: { attempt: 1, of: 3, waitMs: 15_000, waitedMs: 15_000, reason: "overload" } });
    op.canonical!.providerWait = { attempt: 2, of: 3, waitedMs: 45_000, reason: "overload" };
    expect(ladder.planProviderWait(op, "overload", undefined, () => 0.5)).toMatchObject({ kind: "wait", plan: { attempt: 3, waitMs: 60_000, waitedMs: 105_000 } });
    op.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" };
    expect(ladder.planProviderWait(op, "overload")).toEqual({ kind: "exhausted", waits: 3, waitedMs: 105_000, reason: "overload" });
  });

  it("ends an outage sooner when the provider's long waits would run past the lane's budget", () => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { attempt: 1, of: 3, waitedMs: 120_000, reason: "overload" };
    expect(ladder.planProviderWait(op, "overload", 120_000)).toEqual({ kind: "exhausted", waits: 1, waitedMs: 120_000, reason: "overload" });
  });
});

// 2026-12-24, 02:44: a subscription's limit refused the chat leading a night's
// work and its three workers, naming no wait. Each re-sent three times in ten
// seconds and failed; the limit lifted at about 06:15 and nothing ran until
// the owner typed at 11:47. And before that a 429 naming a wait longer than
// the lane's budget ended the op at once. A rate limit pauses the op.
describe("a rate limit is waited until it lifts", () => {
  const mid = () => 0.5;
  const HOUR = 60 * 60_000;

  it.each(["interactive", "background", "agent", "build"] as const)("on the %s lane the provider's own wait is waited in full, however long", (lane) => {
    for (const asked of [45_000, 30 * 60_000, 3.5 * HOUR, 23 * HOUR]) {
      expect(ladder.planProviderWait(makeOp(lane), "rateLimit", asked, mid))
        .toEqual({ kind: "wait", plan: { attempt: 1, of: 0, waitMs: asked, waitedMs: asked, reason: "rateLimit" } });
    }
  });

  it("a 429 that names no wait is asked again less and less often, four times an hour at the least", () => {
    expect(ladder.RATE_LIMIT_PROBE_STEPS_MS).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000]);
    const op = makeOp("background");
    const waits: number[] = [];
    for (let i = 0; i < 12; i++) {
      const next = ladder.planProviderWait(op, "rateLimit", undefined, mid);
      if (next.kind !== "wait") throw new Error(`gave up at wait ${i + 1}`);
      waits.push(next.plan.waitMs);
      op.canonical!.providerWait = next.plan;
    }
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 900_000, 900_000, 900_000, 900_000, 900_000]);
    // Jittered like every step, so ops parked together do not come back together.
    expect(ladder.rateLimitWaitMs(7, undefined, () => 0)).toBe(720_000);
    expect(ladder.rateLimitWaitMs(7, undefined, () => 0.999999)).toBeLessThanOrEqual(1_080_000);
  });

  it("a provider that asks for a second while its limit holds is not asked every second", () => {
    expect([1, 3, 7, 30].map((attempt) => ladder.rateLimitWaitMs(attempt, 1_000, mid))).toEqual([15_000, 60_000, 900_000, 900_000]);
  });

  it("outlasts the night that ended it: no wait named, held for three and a half hours", () => {
    const op = makeOp("interactive");
    let waitedMs = 0;
    let probes = 0;
    while (waitedMs < 3.5 * HOUR) {
      const next = ladder.planProviderWait(op, "rateLimit", undefined, mid);
      expect(next.kind).toBe("wait");
      if (next.kind !== "wait") return;
      op.canonical!.providerWait = next.plan;
      waitedMs = next.plan.waitedMs;
      probes++;
    }
    expect(probes).toBeLessThan(25);
    // The limit lifted: the next send is at most a quarter of an hour (plus jitter) behind it.
    expect(ladder.rateLimitWaitMs(probes + 1, undefined, () => 0.999999)).toBeLessThanOrEqual(18 * 60_000);
  });

  it("ends only once the limit has held for a day, saying so", () => {
    expect(ladder.RATE_LIMIT_WAIT_LIMIT_MS).toBe(24 * HOUR);
    const op = makeOp("background");
    op.canonical!.providerWait = { attempt: 99, of: 0, waitedMs: 24 * HOUR - 60_000, reason: "rateLimit" };
    expect(ladder.planProviderWait(op, "rateLimit", undefined, mid)).toEqual({ kind: "exhausted", waits: 99, waitedMs: 24 * HOUR - 60_000, reason: "rateLimit" });
    writeOp(op);
    const r = ladder.recoverProviderOutage(op, { code: "http_429", message: "rate limited", retryable: false, statusCode: 429 }, nothing, mid);
    expect(r).toMatchObject({ terminalReason: "error" });
    expect(readOp(op.id)?.canonical?.state).toBe("failed");
    const event = readCanonicalEvents(op.id).find((e) => e.type === "error");
    expect(String(event?.body?.message)).toMatch(/^The model provider's rate limit held for about 24 hours \(99 retries; last error: rate limited\)\. Stopping/);
  });

  it("counts a limit's waits and an outage's apart: hours spent on one leave the other whole", () => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { attempt: 14, of: 0, waitedMs: 3 * HOUR, reason: "rateLimit" };
    expect(ladder.planProviderWait(op, "overload", undefined, mid)).toEqual({ kind: "wait", plan: { attempt: 1, of: 3, waitMs: 15_000, waitedMs: 15_000, reason: "overload" } });
    op.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" };
    expect(ladder.planProviderWait(op, "rateLimit", undefined, mid)).toEqual({ kind: "wait", plan: { attempt: 1, of: 0, waitMs: 15_000, waitedMs: 15_000, reason: "rateLimit" } });
  });

  /**
   * Each provider's 429 as its adapter hands it over (status, headers, body,
   * read by provider-error.ts as the adapters read it), named and not. Every
   * provider is listed, so a new one fails here until its refusal is covered.
   */
  const at = Date.now();
  const inSeconds = (s: number) => String(Math.round(at / 1000) + s);
  const REFUSALS: Record<(typeof PROVIDER_IDS)[number], { headers: Record<string, string>; body: string; waitMs?: number }> = {
    // A subscription's five-hour window, spent.
    anthropic: { headers: { "anthropic-ratelimit-unified-5h-status": "rejected", "anthropic-ratelimit-unified-5h-reset": inSeconds(12_600) }, body: '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}', waitMs: 12_600_000 },
    // The night of 2026-12-24: the same refusal, with no reset counted.
    "anthropic-api": { headers: {}, body: '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}' },
    codex: { headers: {}, body: '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":7200}}', waitMs: 7_200_000 },
    openai: { headers: { "x-ratelimit-remaining-tokens": "0", "x-ratelimit-reset-tokens": "6m0s" }, body: '{"error":{"message":"Rate limit reached for requests","type":"tokens","code":"rate_limit_exceeded"}}', waitMs: 360_000 },
    xai: { headers: { "retry-after": "90" }, body: '{"error":"Too many requests"}', waitMs: 90_000 },
    gemini: { headers: {}, body: '{"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"You exceeded your current quota","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"41s"}]}}', waitMs: 41_000 },
    cerebras: { headers: { "x-ratelimit-remaining-requests-day": "0", "x-ratelimit-reset-requests-day": "3600" }, body: '{"message":"Requests per day limit exceeded","type":"too_many_requests_error","code":"request_quota_exceeded"}', waitMs: 3_600_000 },
    "ollama-cloud": { headers: {}, body: '{"error":"you have reached your hourly usage limit, rate limit exceeded"}' },
    // A local server or a gateway in front of one: a bare 429.
    local: { headers: {}, body: "Too Many Requests" },
    custom: { headers: {}, body: '{"error":{"message":"rate limit exceeded"}}' },
  };

  it.each(PROVIDER_IDS.flatMap((provider) => (["interactive", "background"] as const).map((lane) => [provider, lane] as const)))(
    "%s on the %s lane: its 429 parks the op, for the wait it names or the first probe",
    (provider, lane) => {
      const refusal = REFUSALS[provider];
      expect(refusal, `list ${provider}'s 429 in REFUSALS`).toBeDefined();
      const fields = providerErrorFields(429, refusal.headers, refusal.body, at);
      const op = makeOp(lane, { model: `${provider}-model` });
      const r = ladder.recoverProviderOutage(op, { code: "http_429", message: `${provider} 429: ${refusal.body}`, retryable: false, ...fields }, nothing, mid);
      expect(r).toMatchObject({ terminalReason: null, providerWait: { attempt: 1, of: 0, reason: "rateLimit" } });
      // A background op also waits its place in the model's line: a minute at the least.
      const least = lane === "background" ? Math.max(refusal.waitMs ?? 15_000, 60_000) : refusal.waitMs ?? 15_000;
      // (A reset header is a time in whole seconds: within one of the wait it names.)
      expect(r?.providerWait?.waitMs).toBeGreaterThanOrEqual(least - 1_000);
      expect(r?.providerWait?.waitMs).toBeLessThanOrEqual(least + 1_000);
    },
  );
});

// 2026-12-07: eight Opus agents of one build parked for the same two minutes
// and came back in the same second, again and again, for an hour and forty
// minutes. The model's line brings background ops back one at a time.
describe("a 429 opens the model's line", () => {
  const limited = (retryAfterMs: number) => ({ code: "http_429", message: "rate limited", retryable: false, statusCode: 429, retryAfterMs, rateLimit: "unified-status=rejected retry-after=30" });

  it("background ops come back one at a time, RATE_LIMIT_SPACING_MS apart", () => {
    const waits = [0, 1, 2].map(() => ladder.recoverProviderOutage(makeOp("background"), limited(30_000), nothing, () => 0.5)?.providerWait?.waitMs ?? 0);
    expect(waits[0]).toBeGreaterThanOrEqual(60_000 - 50); // the cool-down: a minute at least
    expect(waits[1] - waits[0]).toBeGreaterThanOrEqual(RATE_LIMIT_SPACING_MS - 50);
    expect(waits[2] - waits[1]).toBeGreaterThanOrEqual(RATE_LIMIT_SPACING_MS - 50);
  });

  it("the chat never queues behind them: it waits only what the provider asked", () => {
    ladder.recoverProviderOutage(makeOp("background"), limited(30_000), nothing, () => 0.5);
    const chat = ladder.recoverProviderOutage(makeOp("interactive"), limited(30_000), nothing, () => 0.5);
    expect(chat?.providerWait?.waitMs).toBe(30_000);
  });

  it("records the refused chat, so the app's messages to it wait for the limit", () => {
    ladder.recoverProviderOutage(makeOp("interactive", { sessionId: "chat-refused" }), limited(30_000), nothing, () => 0.5);
    expect(chatCoolDownLeftMs("chat-refused")).toBeGreaterThan(0);
    expect(chatCoolDownLeftMs("chat-other")).toBe(0);
  });

  it("an op of another model is not held by it", () => {
    ladder.recoverProviderOutage(makeOp("background"), limited(30_000), nothing, () => 0.5);
    const other = ladder.recoverProviderOutage(makeOp("background", { model: "other-model" }), overloaded, nothing, () => 0.5);
    expect(other?.providerWait?.waitMs).toBe(15_000);
  });
});

describe("what the ladder waits out", () => {
  it.each([
    ["a 529 overload", overloaded],
    ["a 503", { code: "http_503", message: "Service Unavailable", retryable: false, statusCode: 503 }],
    ["a dropped connection", { code: "transport_error", message: "fetch failed", retryable: false }],
    ["a timeout", new Error("xai call threw: The operation was aborted due to timeout")],
  ])("%s, before the turn produced anything", (_label, error) => {
    const r = ladder.recoverProviderOutage(makeOp("interactive"), error, nothing, () => 0.5);
    expect(r).toMatchObject({ terminalReason: null, cancelled: false, providerWait: { attempt: 1, of: 3 } });
    expect(r?.retryCode).toBeTruthy();
  });

  /** fetch's rejection when nothing listens at `address` (undici's shape). */
  function refusedAt(address: string): TypeError {
    const socket = Object.assign(new Error(`connect ECONNREFUSED ${address}:11434`), { code: "ECONNREFUSED", address, port: 11434, syscall: "connect" });
    return new TypeError("fetch failed", { cause: socket });
  }

  it.each([
    ["thrown, at 127.0.0.1 (a local runtime's default endpoint)", refusedAt("127.0.0.1")],
    ["thrown, at ::1", refusedAt("::1")],
    ["thrown, at localhost (both families refused)", new TypeError("fetch failed", { cause: Object.assign(new AggregateError([refusedAt("::1").cause, refusedAt("127.0.0.1").cause], ""), { code: "ECONNREFUSED" }) })],
    ["reported by the transport", { code: "transport_error", message: "fetch failed", retryable: false, refusedOnLoopback: true }],
    ["reported as text, Go's wording", { code: "transport_error", message: "dial tcp [::1]:11434: connect: connection refused", retryable: false }],
    ["reported as text, Node's wording", { code: "transport_error", message: "connect ECONNREFUSED 127.0.0.1:1234", retryable: false }],
  ])("not a refused connection on this machine, %s: nothing is listening, the turn fails fast", (_label, error) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), error, nothing)).toBeUndefined();
  });

  it.each([
    ["thrown, at a remote address", refusedAt("203.0.113.7")],
    ["reported as text, at a remote host", { code: "transport_error", message: "connect ECONNREFUSED 203.0.113.7:443", retryable: false }],
    ["a remote host whose name starts like localhost", { code: "transport_error", message: "connect ECONNREFUSED localhost.example.com:443", retryable: false }],
  ])("a refused connection elsewhere, %s, is waited out", (_label, error) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), error, nothing, () => 0.5)).toMatchObject({ providerWait: { attempt: 1, reason: "network" } });
  });

  it.each([
    ["a gateway's 502 naming its own upstream at 127.0.0.1", { code: "http_502", message: "502 Bad Gateway: dial tcp 127.0.0.1:8080: connect: connection refused", retryable: false, statusCode: 502 }],
    ["a gateway's 503 naming its own upstream at localhost", { code: "http_503", message: "upstream connect ECONNREFUSED localhost:9000", retryable: false, statusCode: 503 }],
  ])("a remote reply that reports its own upstream refused, %s, is waited out", (_label, error) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), error, nothing, () => 0.5)).toMatchObject({ providerWait: { attempt: 1, reason: "overload" } });
  });

  it.each([
    ["billing (402)", { code: "http_402", message: "Payment required", retryable: false, statusCode: 402 }],
    ["a missing model", { code: "http_404", message: "not found", retryable: false, statusCode: 404 }],
    ["auth", { code: "http_401", message: "invalid x-api-key", retryable: false, statusCode: 401 }],
    ["a content filter", { code: "model_refusal", message: "content_filter: blocked", retryable: false }],
    ["an over-window request", { code: "context_window_exceeded", message: "Request needs ~70k tokens", retryable: false }],
    ["a provider's over-window refusal", { code: "http_400", message: "prompt is too long: 210000 tokens > 200000 maximum", retryable: false, statusCode: 400 }],
    ["a malformed tool call", { code: "transport_error", message: "500 failed to parse tool call arguments", retryable: false, statusCode: 500 }],
    ["a quota only paying lifts", { code: "http_429", message: "You exceeded your current quota, please check your plan and billing details.", retryable: false, statusCode: 429, providerCode: "insufficient_quota" }],
    ["the idle watchdog's stall", { code: "stalled", message: "no adapter reports for 600000ms — model presumed stuck (timeout)", retryable: false }],
    ["a report the adapter marked retryable (the op's own re-queue)", { code: "runtime_reconstruction_unavailable", message: "503 temporarily unavailable", retryable: true }],
  ])("not %s", (_label, error) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), error, nothing)).toBeUndefined();
  });

  it.each([
    ["that says when it lifts", { code: "http_429", message: "rate limited", retryable: false, statusCode: 429, retryAfterMs: 30_000 }, 30_000],
    ["that does not", { code: "http_429", message: "rate limited", retryable: false, statusCode: 429 }, 15_000],
    ["thrown, with nothing but its status", Object.assign(new Error("Anthropic 429: This request would exceed your account's rate limit. Please try again later."), { status: 429 }), 15_000],
  ])("a rate limit %s, before the turn produced anything", (_label, error, waitMs) => {
    const r = ladder.recoverProviderOutage(makeOp("interactive"), error, nothing, () => 0.5);
    expect(r).toMatchObject({ terminalReason: null, cancelled: false, providerWait: { attempt: 1, of: 0, waitMs, reason: "rateLimit" } });
    expect(r?.retryCode).toBeTruthy();
  });

  it.each([
    ["text streamed", { ...nothing, streamed: true }],
    ["a message was finalized", { ...nothing, finalized: 1 }],
    ["a tool call was asked for", { ...nothing, toolCalls: 1 }],
    ["the provider ran a tool", { ...nothing, observedTools: 1 }],
  ])("not once %s: that turn is resumed, not waited", (_label, activity) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), overloaded, activity)).toBeUndefined();
  });
});

describe("exhaustion", () => {
  it("fails the op adapter_error_exhausted, saying how long it waited and what failed", () => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" };
    writeOp(op);
    const r = ladder.recoverProviderOutage(op, overloaded, nothing);
    expect(r).toMatchObject({ terminalReason: "error", cancelled: false });
    expect(readOp(op.id)?.canonical?.state).toBe("failed");
    const event = readCanonicalEvents(op.id).find((e) => e.type === "error");
    expect(event?.body).toMatchObject({ code: "adapter_error_exhausted", retryable: false });
    expect(String(event?.body?.message)).toMatch(/^The model provider stayed unavailable for about 2 minutes \(3 retries; last error: Overloaded\)\. Stopping/);
  });

  it("leaves the failed op no wait to resume: providerWait and retryNotBefore are cleared", () => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" };
    op.canonical!.retryNotBefore = new Date(Date.now() + 60_000).toISOString();
    writeOp(op);
    ladder.recoverProviderOutage(op, overloaded, nothing);
    const failed = readOp(op.id)!;
    expect(failed.canonical?.state).toBe("failed");
    expect(failed.canonical?.providerWait ?? null).toBeNull();
    expect(failed.canonical?.retryNotBefore ?? null).toBeNull();
  });
});

describe("one wait, parked by the worker", () => {
  it("persists the wait and its count, queues the op, and says so with a countdown", async () => {
    const op = makeOp("interactive");
    writeOp(op);
    const chunks: unknown[] = [];
    const off = subscribeOpStream(op.id, (c) => chunks.push(c));
    const r = ladder.recoverProviderOutage(op, overloaded, nothing, () => 0.5)!;
    const before = Date.now();
    expect(await handleAdapterRetry(op, r.retryCode!, r.retryMessage, r.providerWait)).toBe("retrying");
    off();
    resetScheduler();
    const parked = readOp(op.id)!;
    expect(parked.canonical?.state).toBe("queued");
    expect(parked.canonical?.providerWait).toEqual({ attempt: 1, of: 3, waitedMs: 15_000, reason: "overload" });
    expect(Date.parse(parked.canonical!.retryNotBefore!)).toBeGreaterThanOrEqual(before + 15_000 - 50);
    expect(parked.lastFailureReason).toBe("provider_wait:transport_error");
    expect(parked.attemptCount).toBe(0);
    // The notice is read back from what the op carries, a moment after it was written.
    const notice = (chunks as Array<{ providerRetry?: { waitMs: number } }>).find((c) => c.providerRetry)?.providerRetry;
    expect(notice).toEqual({ attempt: 1, of: 3, waitMs: expect.any(Number), retryAt: Date.parse(parked.canonical!.retryNotBefore!), reason: "overload", durable: true });
    expect(notice!.waitMs).toBeGreaterThan(15_000 - 200);
    expect(notice!.waitMs).toBeLessThanOrEqual(15_000);
  });

  it("parks a rate-limited op for the hours its limit holds, and says the wait again each minute", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const op = makeOp("interactive");
      writeOp(op);
      const chunks: Array<{ providerRetry?: { waitMs: number; reason: string; of: number } }> = [];
      const off = subscribeOpStream(op.id, (c) => chunks.push(c as (typeof chunks)[number]));
      const limited = { code: "http_429", message: "rate limited", retryable: false, statusCode: 429, retryAfterMs: 3.5 * 60 * 60_000 };
      const r = ladder.recoverProviderOutage(op, limited, nothing, () => 0.5)!;
      const before = Date.now();
      expect(await handleAdapterRetry(op, r.retryCode!, r.retryMessage, r.providerWait)).toBe("retrying");
      const parked = readOp(op.id)!;
      expect(parked.canonical?.state).toBe("queued");
      expect(parked.canonical?.providerWait).toEqual({ attempt: 1, of: 0, waitedMs: 12_600_000, reason: "rateLimit" });
      expect(Date.parse(parked.canonical!.retryNotBefore!)).toBeGreaterThanOrEqual(before + 12_600_000 - 50);
      expect(chunks.filter((c) => c.providerRetry)).toHaveLength(1);
      // A chat opened during the wait hears it within the minute.
      vi.advanceTimersByTime(PROVIDER_WAIT_NOTICE_MS * 2);
      const said = chunks.filter((c) => c.providerRetry).map((c) => c.providerRetry!);
      expect(said).toHaveLength(3);
      expect(said.every((n) => n.reason === "rateLimit" && n.of === 0 && n.waitMs > 12_000_000)).toBe(true);
      // Once the op is no longer parked the notice stops.
      const resumed = readOp(op.id)!;
      resumed.canonical!.state = "running";
      writeOp(resumed);
      vi.advanceTimersByTime(PROVIDER_WAIT_NOTICE_MS * 3);
      expect(chunks.filter((c) => c.providerRetry)).toHaveLength(3);
      off();
    } finally {
      vi.useRealTimers();
      resetScheduler();
    }
  });
});

// Driven through the real scheduler and worker, as the retry-policy tests do.
describe("through the worker", () => {
  beforeEach(() => { resetCanonicalRuntime(); resetScheduler(); });
  afterEach(() => { resetScheduler(); resetCanonicalRuntime(); });

  /** An adapter whose provider refuses with `fields`, `failures` times, then answers. */
  function flakyProvider(failures: number, fields: Record<string, unknown>): { adapter: () => Adapter; calls: () => number } {
    let calls = 0;
    const adapter = (): Adapter => ({
      name: "flaky-provider",
      version: "1",
      async runTurn(_input, report: (r: AdapterReport) => void) {
        calls++;
        if (calls <= failures) {
          report({ kind: "error", code: "transport_error", message: "Service Unavailable", retryable: false, ...fields } as AdapterReport);
          return { providerState: { adapterName: "flaky-provider", adapterVersion: "1", providerPayload: null }, terminalReason: "error" };
        }
        return { providerState: { adapterName: "flaky-provider", adapterVersion: "1", providerPayload: null }, terminalReason: "done" };
      },
      async abort() {},
    });
    return { adapter, calls: () => calls };
  }

  async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("a rate limit pauses the op and it goes on when the limit lifts, with nothing told to the model", async () => {
    const op = makeOp("background", {}, "queued");
    writeOp(op);
    const first = flakyProvider(1, { statusCode: 429, message: "rate limited" });
    registerAdapterForOp(op.id, first.adapter);
    enqueueOp(op.id, "background");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.state === "queued" && readOp(op.id)?.canonical?.providerWait?.reason === "rateLimit");
    expect(readOp(op.id)?.canonical?.providerWait).toMatchObject({ attempt: 1, of: 0 });
    // No "your previous step hit a transient error" row: the model is told nothing of a wait.
    expect(readCanonicalEvents(op.id).some((e) => e.type === "middleware_fired" && (e.body as { name?: string })?.name === "adapter-throw-recovery")).toBe(false);

    restartWithWaitLeft(op.id, 50);
    const second = flakyProvider(0, {});
    registerAdapterForOp(op.id, second.adapter);
    enqueueOp(op.id, "background");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.state === "succeeded");
    await awaitIdle();
    expect(readOp(op.id)?.canonical?.providerWait ?? null).toBeNull();
    expect([first.calls(), second.calls()]).toEqual([1, 1]);
  });

  it("a message from the user sends a parked op again at once, and one still refused is parked again", async () => {
    const op = makeOp("interactive", {}, "queued");
    writeOp(op);
    const provider = flakyProvider(Infinity, { statusCode: 429, message: "rate limited", retryAfterMs: 3 * 60 * 60_000 });
    registerAdapterForOp(op.id, provider.adapter);
    enqueueOp(op.id, "interactive");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.state === "queued" && readOp(op.id)?.canonical?.providerWait?.attempt === 1);
    expect(provider.calls()).toBe(1);

    expect(opSendParkedNow(op.id)).toBe(true);
    await waitFor(() => readOp(op.id)?.canonical?.state === "queued" && readOp(op.id)?.canonical?.providerWait?.attempt === 2);
    expect(provider.calls()).toBe(2);
    expect(Date.parse(readOp(op.id)!.canonical!.retryNotBefore!)).toBeGreaterThan(Date.now() + 2 * 60 * 60_000);

    // An op that is not parked is left alone.
    const running = makeOp("interactive");
    writeOp(running);
    expect(opSendParkedNow(running.id)).toBe(false);
    expect(opSendParkedNow("op_unknown")).toBe(false);
    opCancel(op.id, "user");
    await awaitIdle();
  });

  it("a Stop during the wait ends the op cancelled", async () => {
    const op = makeOp("background", {}, "queued");
    writeOp(op);
    const provider = flakyProvider(Infinity, { statusCode: 503 });
    registerAdapterForOp(op.id, provider.adapter);
    enqueueOp(op.id, "background");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.state === "queued" && readOp(op.id)?.canonical?.providerWait?.attempt === 1);
    expect(Date.parse(readOp(op.id)!.canonical!.retryNotBefore!)).toBeGreaterThan(Date.now() + 5_000);

    expect(opCancel(op.id, "user")).toEqual({ ok: true });
    await awaitIdle();

    expect(readOp(op.id)?.canonical?.state).toBe("cancelled");
    expect(provider.calls()).toBe(1);
  });

  /**
   * The process goes away mid-wait (nothing in memory survives) and comes back
   * with only `leftMs` of the wait to go, as after a long restart: the wait
   * the op carries is moved, nothing else. Returns when the wait is over.
   */
  function restartWithWaitLeft(opId: string, leftMs: number): number {
    resetScheduler();
    resetCanonicalRuntime();
    const parked = readOp(opId)!;
    const notBefore = Date.now() + leftMs;
    parked.canonical!.retryNotBefore = new Date(notBefore).toISOString();
    writeOp(parked);
    return notBefore;
  }

  it("a restart mid-wait keeps the wait and the count, and the op resumes when the wait is over", async () => {
    const op = makeOp("background", {}, "queued");
    writeOp(op);
    const first = flakyProvider(1, { statusCode: 503 });
    registerAdapterForOp(op.id, first.adapter);
    enqueueOp(op.id, "background");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.providerWait?.attempt === 1 && readOp(op.id)?.canonical?.state === "queued");

    const notBefore = restartWithWaitLeft(op.id, 250);
    const second = flakyProvider(1, { statusCode: 503 });
    let relaunchedAt = 0;
    registerAdapterForOp(op.id, () => {
      const inner = second.adapter();
      return { ...inner, runTurn: (input, report) => { relaunchedAt ||= Date.now(); return inner.runTurn(input, report); } };
    });
    enqueueOp(op.id, "background");
    pumpScheduler();
    // The boot re-enqueue honors retryNotBefore, and the count goes on at 2.
    await waitFor(() => readOp(op.id)?.canonical?.providerWait?.attempt === 2 && readOp(op.id)?.canonical?.state === "queued");
    expect(relaunchedAt).toBeGreaterThanOrEqual(notBefore);

    // Back once more, and the provider answers: the op succeeds with no wait left on it.
    restartWithWaitLeft(op.id, 50);
    const third = flakyProvider(0, {});
    registerAdapterForOp(op.id, third.adapter);
    enqueueOp(op.id, "background");
    pumpScheduler();
    await waitFor(() => readOp(op.id)?.canonical?.state === "succeeded");
    await awaitIdle();

    const done = readOp(op.id)!;
    expect(done.canonical?.providerWait ?? null).toBeNull();
    expect([first.calls(), second.calls(), third.calls()]).toEqual([1, 1, 1]);
  });
});

// The owner's rule: waiting never changes the provider or model. Every
// provider is listed, so a new one is covered the day it is added.
describe("the ladder never changes the op's provider or model", () => {
  it.each(PROVIDER_IDS.flatMap((provider) => (["interactive", "background"] as const).map((lane) => [provider, lane] as const)))(
    "%s on the %s lane",
    async (provider, lane) => {
      const runtimeDescriptor = {
        kind: "app-build" as const, strategy: "in-canonical-sub-agent" as const, provider, model: `${provider}-model`,
        appName: "a", appDir: "/tmp/a", appUrl: "/apps/a/", prompt: "p", brief: "b", systemPrompt: "s",
      };
      const op = makeOp(lane, { model: `${provider}-model`, runtimeDescriptor });
      writeOp(op);
      const r = ladder.recoverProviderOutage(op, overloaded, nothing)!;
      // The plan names a wait, never a target.
      expect(Object.keys(r.providerWait!).sort()).toEqual(["attempt", "of", "reason", "waitMs", "waitedMs"]);
      await handleAdapterRetry(op, r.retryCode!, r.retryMessage, r.providerWait);
      resetScheduler();
      const after = readOp(op.id)!;
      expect(after.canonical?.state).toBe("queued");
      expect(after.model).toBe(`${provider}-model`);
      expect(after.runtimeDescriptor).toEqual(runtimeDescriptor);
      expect(after.canonical?.runtimeFailover).toBeUndefined();
    },
  );
});
