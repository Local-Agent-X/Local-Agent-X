// The internet went away in the middle of a task: the task pauses and goes on
// when the connection is back, for up to six hours, on every lane. Which
// errors say so on each provider's wire is adapters/provider-error-shape.test.ts;
// here is what the ladder and the worker do with one.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Op } from "../../ops/types.js";
import type { Adapter, AdapterReport } from "../adapter-contract.js";

// op-store binds its base dir at import, so the override must land first.
const previousDataDir = process.env.LAX_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "lax-connection-down-"));
process.env.LAX_DATA_DIR = dataDir;

const ladder = await import("./provider-recovery-ladder.js");
const { readOp, writeOp } = await import("../../ops/op-store.js");
const { readCanonicalEvents } = await import("../store.js");
const { awaitIdle, enqueueOp, pumpScheduler, resetScheduler } = await import("../scheduler.js");
const { registerAdapterForOp, resetCanonicalRuntime } = await import("../runtime.js");
const { opCancel, opSendParkedNow, subscribeOpStream } = await import("../control-api.js");
const { sweepStaleCanonicalOps } = await import("../recovery.js");
const { shownError } = await import("../public/shown-error.js");

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const HOUR = 60 * 60_000;
const mid = () => 0.5;
const nothing = { streamed: false, finalized: 0, toolCalls: 0, observedTools: 0 };
/** What an adapter reports when nothing answered (provider-error-shape.test.ts). */
const offline = { code: "transport_error", message: "Connection error.", retryable: false, unreachable: true, connectionDown: true };
const overloaded = { code: "transport_error", message: "Overloaded", retryable: false, statusCode: 529 };
/** A stream the network cut off once it had started. */
const cutOff = { code: "transport_error", message: "Anthropic error: terminated", retryable: false };
let seq = 0;

function makeOp(lane: Op["lane"], state: "running" | "queued" = "running", maxWallTimeMs = 0, preferredProvider?: string): Op {
  const id = `op_connection_${seq++}_${process.hrtime.bigint().toString(36)}`;
  return {
    id, type: "freeform", task: "outlast the outage", lane,
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000, 30_000, 120_000] },
    ownerId: "local-user", visibility: "private", status: state, createdAt: new Date().toISOString(), attemptCount: 0, model: "test-model",
    canonical: { state, flagValue: true, sessionId: `session-${id}` },
    contextPack: {
      task: { description: "resume", successCriteria: [], constraints: [], notWhatToRedo: [] },
      context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
      capabilities: {},
      budget: { maxIterations: 8, maxTokens: 0, maxWallTimeMs, maxSelfEditCalls: 0 },
      routing: { lane, ...(preferredProvider ? { preferredProvider } : {}) },
      secrets: { allowed: [] },
    },
  } as unknown as Op;
}

describe("the schedule of a connection that is down", () => {
  it.each(["interactive", "background", "agent", "build"] as const)("on the %s lane asks at 15/30/60/120 s, then every 3 minutes, and counts no tries out", (lane) => {
    const op = makeOp(lane);
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) {
      const plan = ladder.recoverProviderOutage(op, offline, nothing, mid)!.providerWait!;
      expect(plan).toMatchObject({ attempt: i + 1, of: 0, reason: "connection" });
      waits.push(plan.waitMs);
      op.canonical!.providerWait = plan;
    }
    expect(waits).toEqual([15_000, 30_000, 60_000, 120_000, 180_000, 180_000, 180_000]);
  });

  it("goes on for six hours and no longer, then fails saying how long the connection was down", () => {
    const op = makeOp("interactive", "running", 0, "xai");
    writeOp(op);
    let last;
    for (;;) {
      const r = ladder.recoverProviderOutage(op, offline, nothing, mid)!;
      if (!r.providerWait) { last = r; break; }
      op.canonical!.providerWait = r.providerWait;
    }
    expect(last).toMatchObject({ terminalReason: "error" });
    expect(readOp(op.id)?.canonical).toMatchObject({ state: "failed", providerWait: null, retryNotBefore: null });
    const body = readCanonicalEvents(op.id).find((e) => e.type === "error")!.body;
    expect(body).toMatchObject({ code: "adapter_error_exhausted", retryable: false });
    expect(body?.message).toMatch(/^The connection to xAI Grok stayed down for about 6 hours \(\d+ retries; last error: Connection error\.\)\. Stopping: try again once this computer is back online\.$/);
    // The owner reads their own words in place of that line.
    expect(shownError(body).message).toBe("The connection stayed down for about 6 hours. Couldn't reach xAI Grok. Check your computer's internet connection, then send your message again.");
  });

  it("stops at the limit exactly: the wait that would pass it is not taken", () => {
    const op = makeOp("background");
    op.canonical!.providerWait = { attempt: 100, of: 0, waitedMs: 6 * HOUR - 180_000, reason: "connection" };
    expect(ladder.planProviderWait(op, "connection", undefined, mid)).toMatchObject({ kind: "wait", plan: { waitedMs: ladder.CONNECTION_WAIT_LIMIT_MS } });
    op.canonical!.providerWait.waitedMs += 1;
    expect(ladder.planProviderWait(op, "connection", undefined, mid)).toMatchObject({ kind: "exhausted", waits: 100, reason: "connection" });
  });

  it("names the provider generally when the op does not say which", () => {
    const op = makeOp("background");
    op.canonical!.providerWait = { attempt: 100, of: 0, waitedMs: 6 * HOUR, reason: "connection" };
    writeOp(op);
    ladder.recoverProviderOutage(op, offline, nothing, mid);
    expect(readCanonicalEvents(op.id).find((e) => e.type === "error")?.body?.message).toMatch(/^The connection to the model provider stayed down for about 6 hours/);
  });
});

describe("the three kinds of wait are counted apart", () => {
  const SPENT = {
    outage: { attempt: 3, of: 3, waitedMs: 105_000, reason: "overload" },
    rateLimit: { attempt: 40, of: 0, waitedMs: 23.99 * HOUR, reason: "rateLimit" },
    connection: { attempt: 120, of: 0, waitedMs: 6 * HOUR, reason: "connection" },
  } as const;
  const FAILS = {
    outage: overloaded,
    rateLimit: { code: "http_429", message: "rate limited", retryable: false, statusCode: 429 },
    connection: offline,
  } as const;
  const kinds = ["outage", "rateLimit", "connection"] as const;

  it.each(kinds.flatMap((spent) => kinds.map((next) => [spent, next] as const)))("%s spent, then %s", (spent, next) => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { ...SPENT[spent] };
    writeOp(op);
    const r = ladder.recoverProviderOutage(op, FAILS[next], nothing, mid);
    if (spent === next) expect(r).toMatchObject({ terminalReason: "error" });
    else expect(r?.providerWait).toMatchObject({ attempt: 1, waitMs: 15_000 });
  });

  it("the outage's own categories are one kind still", () => {
    const op = makeOp("interactive");
    op.canonical!.providerWait = { attempt: 2, of: 3, waitedMs: 45_000, reason: "network" };
    expect(ladder.recoverProviderOutage(op, overloaded, nothing, mid)?.providerWait).toMatchObject({ attempt: 3, of: 3 });
  });
});

describe("what is not the connection being down", () => {
  const socket = (code: string, extra: object = {}) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, ...extra }) });
  it.each([
    ["a connection that was made and reset", socket("ECONNRESET", { syscall: "read" })],
    ["a socket the other side closed", socket("UND_ERR_SOCKET")],
    ["a remote host that refused", socket("ECONNREFUSED", { address: "203.0.113.7" })],
    ["one address with no route and one that refused", new TypeError("fetch failed", { cause: new AggregateError([
      Object.assign(new Error("x"), { code: "ENETUNREACH" }), Object.assign(new Error("x"), { code: "ECONNREFUSED", address: "203.0.113.7" })]) })],
    ["a timeout waiting for the reply", socket("UND_ERR_HEADERS_TIMEOUT")],
    ["words alone", { code: "transport_error", message: "getaddrinfo ENOTFOUND api.example.test", retryable: false }],
    ["a 503", { code: "http_503", message: "Service Unavailable", retryable: false, statusCode: 503 }],
    ["an overload", overloaded],
  ])("%s: today's outage schedule", (_label, error) => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), error, nothing, mid)?.providerWait).toMatchObject({ attempt: 1, of: 3, waitMs: 15_000 });
    expect(ladder.recoverProviderOutage(makeOp("background"), error, nothing, mid)?.providerWait).toMatchObject({ attempt: 1, of: 8, waitMs: 15_000 });
  });

  it("a local runtime that is not running still fails fast", () => {
    expect(ladder.recoverProviderOutage(makeOp("interactive"), socket("ECONNREFUSED", { address: "127.0.0.1" }), nothing)).toBeUndefined();
  });
});

describe("through the worker", () => {
  beforeEach(() => { resetCanonicalRuntime(); resetScheduler(); });
  afterEach(() => { resetScheduler(); resetCanonicalRuntime(); });

  type Step = AdapterReport[] | "answers";
  /** An adapter that plays `script`, one step a call; the last one repeats. */
  function scripted(script: Step[]): { adapter: () => Adapter; calls: () => number } {
    let calls = 0;
    const adapter = (): Adapter => ({
      name: "scripted", version: "1",
      async runTurn(input, report) {
        const step = script[Math.min(calls++, script.length - 1)];
        const providerState = { adapterName: "scripted", adapterVersion: "1", providerPayload: null };
        const answer: AdapterReport = { kind: "message_finalized", message: { messageId: `a-${input.opId}-${calls}`, role: "assistant", content: { text: "All done." } } };
        for (const r of step === "answers" ? [answer] : step) report(r);
        return { providerState, terminalReason: step === "answers" ? "done" : "error" };
      },
      async abort() {},
    });
    return { adapter, calls: () => calls };
  }
  const down: AdapterReport[] = [{ kind: "error", ...offline }];
  /** An answer cut off half way, as every adapter reports one: the words, the
   *  partial finalized, the failure. */
  const midAnswer: AdapterReport[] = [
    { kind: "stream_chunk", body: { delta: "Here is the first half" } },
    { kind: "error", ...cutOff },
    { kind: "message_finalized", message: { messageId: "partial", role: "assistant", content: { text: "Here is the first half" } } },
  ];

  async function waitFor(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 8_000;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("condition timed out");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  const canonical = (op: Op) => readOp(op.id)?.canonical;
  const parkedOn = (op: Op, attempt: number) => () => canonical(op)?.state === "queued" && canonical(op)?.providerWait?.attempt === attempt;
  function start(op: Op, make: () => Adapter): void {
    registerAdapterForOp(op.id, make);
    enqueueOp(op.id, op.lane as "interactive" | "background");
    pumpScheduler();
  }
  function submit(lane: "interactive" | "background", make: () => Adapter, maxWallTimeMs = 0): Op {
    const op = makeOp(lane, "queued", maxWallTimeMs);
    writeOp(op);
    start(op, make);
    return op;
  }
  /** The process goes away mid-wait and comes back with `leftMs` of it to go. */
  function restartWithWaitLeft(op: Op, leftMs: number): void {
    resetScheduler();
    resetCanonicalRuntime();
    const parked = readOp(op.id)!;
    parked.canonical!.retryNotBefore = new Date(Date.now() + leftMs).toISOString();
    writeOp(parked);
  }

  it.each(["interactive", "background"] as const)("the %s op pauses, outlasts every outage try, and goes on when the connection is back", async (lane) => {
    const notices: unknown[] = [];
    const script: Step[] = [...Array<Step>(12).fill(down), "answers"];
    const provider = scripted(script);
    const op = submit(lane, provider.adapter);
    const off = subscribeOpStream(op.id, (chunk) => notices.push((chunk as { providerRetry?: unknown }).providerRetry));
    for (let attempt = 1; attempt <= 12; attempt++) {
      await waitFor(parkedOn(op, attempt));
      expect(canonical(op)?.providerWait).toMatchObject({ of: 0, reason: "connection" });
      expect(opSendParkedNow(op.id)).toBe(true);
    }
    await waitFor(() => canonical(op)?.state === "succeeded");
    await awaitIdle();
    off();
    expect(provider.calls()).toBe(13);
    expect(canonical(op)?.providerWait ?? null).toBeNull();
    expect(notices).toContainEqual(expect.objectContaining({ reason: "connection", durable: true, of: 0 }));
    // A wait is a status: nothing on the record says an error happened.
    expect(readCanonicalEvents(op.id).filter((e) => e.type === "error")).toEqual([]);
  });

  it.each(["interactive", "background"] as const)("on the %s lane, dropped half way through an answer and still down: the re-sent call waits for the connection", async (lane) => {
    const provider = scripted([midAnswer, down, down, down, down, "answers"]);
    const op = submit(lane, provider.adapter);
    for (let attempt = 1; attempt <= 4; attempt++) {
      await waitFor(parkedOn(op, attempt));
      expect(canonical(op)?.providerWait?.reason).toBe("connection");
      opSendParkedNow(op.id);
    }
    await waitFor(() => canonical(op)?.state === "succeeded");
    await awaitIdle();
    expect(provider.calls()).toBe(6);
    // One resume, told to the model once; the waits after it add none.
    expect(readCanonicalEvents(op.id).filter((e) => e.type === "error" && !(e.body as { retried?: boolean }).retried).map((e) => (e.body as { code: string }).code)).toEqual(["adapter_retry"]);
  });

  it("a connection that is reset first and then gone moves from the outage's count to its own", async () => {
    const reset: AdapterReport[] = [{ kind: "error", code: "transport_error", message: "read ECONNRESET", retryable: false }];
    const provider = scripted([reset, reset, down, "answers"]);
    const op = submit("interactive", provider.adapter);
    await waitFor(parkedOn(op, 1));
    opSendParkedNow(op.id);
    await waitFor(parkedOn(op, 2));
    expect(canonical(op)?.providerWait).toMatchObject({ of: 3, reason: "network" });
    opSendParkedNow(op.id);
    await waitFor(parkedOn(op, 1));
    expect(canonical(op)?.providerWait).toMatchObject({ of: 0, reason: "connection" });
    opSendParkedNow(op.id);
    await waitFor(() => canonical(op)?.state === "succeeded");
    await awaitIdle();
  });

  it("a restart keeps the wait and its count, and the stale-op sweep leaves a parked op alone", async () => {
    const first = scripted([down]);
    const op = submit("background", first.adapter);
    await waitFor(parkedOn(op, 1));

    restartWithWaitLeft(op, 60_000);
    const second = scripted([down]);
    start(op, second.adapter);
    const before = readOp(op.id)!;
    sweepStaleCanonicalOps();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(second.calls()).toBe(0);
    expect(readOp(op.id)?.attemptCount).toBe(before.attemptCount);
    expect(canonical(op)).toMatchObject({ state: "queued", retryNotBefore: before.canonical!.retryNotBefore, providerWait: { attempt: 1, reason: "connection" } });

    restartWithWaitLeft(op, 20);
    start(op, second.adapter);
    await waitFor(parkedOn(op, 2));
    restartWithWaitLeft(op, 20);
    start(op, scripted(["answers"]).adapter);
    await waitFor(() => canonical(op)?.state === "succeeded");
    await awaitIdle();
  });

  it("time spent parked is not spent from the op's wall clock", async () => {
    const budgetMs = 1_500;
    const provider = scripted([down, "answers"]);
    const op = submit("interactive", provider.adapter, budgetMs);
    await waitFor(parkedOn(op, 1));
    const parkedAt = Date.now();
    restartWithWaitLeft(op, budgetMs + 300);
    start(op, provider.adapter);
    await waitFor(() => canonical(op)?.state === "succeeded" || canonical(op)?.state === "failed");
    await awaitIdle();
    expect(Date.now() - parkedAt).toBeGreaterThan(budgetMs);
    expect(canonical(op)?.state).toBe("succeeded");
  });

  it("Stop ends the wait at once", async () => {
    const provider = scripted([down]);
    const op = submit("interactive", provider.adapter);
    await waitFor(parkedOn(op, 1));
    expect(opCancel(op.id, "user")).toEqual({ ok: true });
    await awaitIdle();
    expect(canonical(op)?.state).toBe("cancelled");
    expect(provider.calls()).toBe(1);
  });
});
