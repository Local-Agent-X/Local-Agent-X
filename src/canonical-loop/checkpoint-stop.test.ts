/**
 * Unit coverage for the checkpoint stop predicate.
 *
 * The worker-level behaviour (interactive continues past maxIterations; stops
 * after two dry stretches) is proved end-to-end in
 * test/worker-honors-iteration-budget.test.ts against a real worker with the
 * real loop-detection middleware. This file pins the predicate itself:
 *
 *   - the dry signal is the MONOTONIC novelty counter, not the size of a
 *     capped Set (the saturation lie that got the first version reverted);
 *   - the spend ceiling binds on real API-key spend against BOTH budgets, and
 *     at the schema DEFAULTS, not only when a user opts in;
 *   - the subscription carve-out is judged per-op from the op's own
 *     credential, never from the process-global "last resolved" source.
 */
import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, rmSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// cost-tracker binds its usage-log path at import time, so LAX_DATA_DIR must be
// redirected before the dynamic imports below — same discipline as
// tool-policy/packs/spend-cap-pack.test.ts.
const prevLaxDir = process.env.LAX_DATA_DIR;
const tmp = mkdtempSync(join(tmpdir(), "lax-checkpoint-stop-"));
process.env.LAX_DATA_DIR = tmp;
afterAll(() => {
  if (prevLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevLaxDir;
  rmSync(tmp, { recursive: true, force: true });
});

const { trackUsage, noteResolvedAuthSource } = await import("../cost-tracker.js");
const { setRuntimeConfig, loadConfig } = await import("../config.js");
const { configSchema } = await import("../config-schema.js");
const { getMiddlewareState, _resetMiddlewareStates } = await import("./middlewares/state.js");
const { createLoopState, noteToolResults } = await import("../agent-guards/loop-detection.js");
const { NOVELTY_MEMORY } = await import("../agent-guards/loop-progress.js");
const { DRY_STRETCHES, DRY_STRETCH_STEPS, evaluateCheckpointStop, evaluateDryStop, evaluateTokenCeiling, checkpointStopFromEvents, describeCheckpointStop } = await import("./checkpoint-stop.js");
const { evaluatePerTurnStop } = await import("./work-check-in.js");
const { loopDetectionMiddleware } = await import("./middlewares/loop-detection.js");
const { stepWaited } = await import("./worker-wall-clock.js");
const { PROVIDER_IDS } = await import("../providers/provider-ids.js");
type CanonicalEvent = import("./types.js").CanonicalEvent;
type LoopState = import("../agent-guards/loop-detection.js").LoopState;
type Op = import("../ops/types.js").Op;
type CredentialSource = import("../ops/types.js").Op["contextPack"]["routing"]["authSource"];

const SESSION = "sess-checkpoint-stop";

function mkOp(id: string, authSource: CredentialSource = "env", sessionId: string = SESSION): Op {
  return {
    id,
    sessionId,
    type: "chat_turn",
    task: "checkpoint stop",
    contextPack: {
      budget: { maxIterations: 160, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
      routing: { lane: "interactive", authSource },
    } as Op["contextPack"],
    lane: "interactive",
    retryPolicy: { maxRecoveryAttempts: 3, backoffMs: [5_000] },
    ownerId: "test",
    visibility: "private",
    status: "pending",
    createdAt: new Date().toISOString(),
    attemptCount: 0,
  };
}

function setBudgets(daily: number, session: number): void {
  setRuntimeConfig({ ...loadConfig(), dailyBudgetUsd: daily, sessionBudgetUsd: session, modelDailyBudgetsUsd: {} });
}

function loopOf(opId: string): LoopState {
  return getMiddlewareState<LoopState>(opId, "loop-detection", createLoopState);
}

/** Feed the op `n` DISTINCT tool results through the real noteToolResults, so
 *  the novelty counter moves the way production moves it. */
let resultSeq = 0;
const lastLearned = new Map<string, string>();
function learn(opId: string, n: number): void {
  const state = loopOf(opId);
  for (let i = 0; i < n; i++) {
    const call = [{ name: "search", arguments: `{"q":"${resultSeq}"}` }];
    const content = `finding-${opId}-${resultSeq++}`;
    lastLearned.set(opId, content);
    noteToolResults(call, state, [{ content, status: "ok" }]);
  }
}

/** Feed the op one result it has ALREADY seen (its most recent one) — learns
 *  nothing. A fresh literal would itself be novel the first time. */
function repeat(opId: string): void {
  const content = lastLearned.get(opId);
  if (content === undefined) throw new Error(`repeat() before learn() for ${opId}`);
  noteToolResults([{ name: "search", arguments: "{}" }], loopOf(opId), [{ content, status: "ok" }]);
}

const DRY_STEPS = DRY_STRETCH_STEPS * DRY_STRETCHES;

/** Run `n` steps the way the worker does, `step` then one dry check; returns
 *  how many ran before the op was stopped, or null when none was. */
function stepsUntilStop(op: Op, n: number, step: () => void, waited = false): number | null {
  for (let i = 1; i <= n; i++) {
    step();
    const d = evaluateDryStop(op, waited);
    if (d.stop) {
      expect(d.reason).toBe("dry-checkpoints");
      return i;
    }
  }
  return null;
}

/** One successful `write` per turn. `path` is the mutation TARGET; `content`
 *  varies every call so a full-args key would always look fresh — only the
 *  target-keyed rule can tell "new file" from "same file rewritten". The tool
 *  result is the same "ok" every time, exactly as a real write's is. */
let writeSeq = 0;
function writeTurn(opId: string, path: string): void {
  const state = loopOf(opId);
  const call = [{ name: "write", arguments: JSON.stringify({ path, content: `v${writeSeq++}` }) }];
  noteToolResults(call, state, [{ content: "ok", status: "ok" }]);
}

/** An `edit` of `path` followed by `bash npm test` whose output is IDENTICAL
 *  every turn — the shape of real iterative work where the only thing that
 *  changes each turn is which file got touched. */
function editThenTestTurn(opId: string, path: string): void {
  const state = loopOf(opId);
  const calls = [
    { name: "edit", arguments: JSON.stringify({ path, old_string: "a", new_string: `b${writeSeq++}` }) },
    { name: "bash", arguments: JSON.stringify({ command: "npm test" }) },
  ];
  noteToolResults(calls, state, [
    { content: "ok", status: "ok" },
    { content: "Tests: 12 passed, 12 total", status: "ok" },
  ]);
}

// $6 of opus output tokens (25/M output).
function spend6Usd(authSource: "env" | "oauth" | "sentinel", sessionId: string = SESSION): void {
  trackUsage(sessionId, "claude-opus-4-8", "anthropic", 0, 240_000, undefined, authSource);
}

beforeEach(() => {
  _resetMiddlewareStates();
  const usageFile = join(tmp, "usage-log.json");
  if (existsSync(usageFile)) unlinkSync(usageFile);
  setBudgets(0, 0);
  noteResolvedAuthSource("env");
});

describe("evaluateDryStop — dry stretches (monotonic counter)", () => {
  it("is 80 steps: two stretches of 40", () => {
    expect([DRY_STRETCH_STEPS, DRY_STRETCHES]).toEqual([40, 2]);
  });

  it("stops at the 80th step in a row with nothing new, not at the 79th", () => {
    const op = mkOp("op-dry");
    expect(stepsUntilStop(op, 1, () => learn(op.id, 3))).toBeNull();
    expect(stepsUntilStop(op, DRY_STEPS - 1, () => repeat(op.id))).toBeNull();
    repeat(op.id);
    const d = evaluateDryStop(op, false);
    expect(d).toMatchObject({ stop: true, reason: "dry-checkpoints" });
    expect(d.detail).toContain("80 steps in a row");
    expect(d.detail).toContain("3 distinct results");
  });

  it("stops an op that never produced anything at its 80th step", () => {
    expect(stepsUntilStop(mkOp("op-empty"), 200, () => {})).toBe(DRY_STEPS);
  });

  it("one new result in the second stretch starts the count again", () => {
    const op = mkOp("op-reset");
    learn(op.id, 1);
    evaluateDryStop(op, false);
    expect(stepsUntilStop(op, DRY_STEPS - 1, () => repeat(op.id))).toBeNull();
    expect(stepsUntilStop(op, 1, () => learn(op.id, 1))).toBeNull();
    expect(stepsUntilStop(op, 200, () => repeat(op.id))).toBe(DRY_STEPS);
  });

  it("the checkpoint itself no longer judges dryness, so checking there adds nothing to the count", () => {
    const op = mkOp("op-checkpoint-only");
    for (let i = 0; i < 5; i++) expect(evaluateCheckpointStop(op)).toMatchObject({ stop: false, reason: null });
    expect(stepsUntilStop(op, 200, () => {})).toBe(DRY_STEPS);
  });

  // REGRESSION (the reason the first version was reverted). loop-detection's
  // seenResultSigs is a FIFO capped at NOVELTY_MEMORY; past that many
  // distinct results its .size is pinned, so a size comparison read every
  // long, productive op as "dry" and killed it. The predicate must read the
  // monotonic counter instead.
  it("keeps a productive op alive past the memory's cap of distinct results, and still stops it once it goes dry", () => {
    const op = mkOp("op-long-productive");
    const loop = loopOf(op.id);
    learn(op.id, NOVELTY_MEMORY);
    expect(loop.seenResultSigs.size).toBe(NOVELTY_MEMORY);

    expect(stepsUntilStop(op, 200, () => learn(op.id, 1))).toBeNull();
    // The Set's size never moved over those 200 steps; the counter did.
    expect(loop.seenResultSigs.size).toBe(NOVELTY_MEMORY);
    expect(loop.progressTotal).toBe(NOVELTY_MEMORY + 200);

    expect(stepsUntilStop(op, 200, () => repeat(op.id))).toBe(DRY_STEPS);
  });
});

describe("evaluateDryStop — waiting is not dryness", () => {
  const WAITS: Array<[string, { tool: string; args: unknown }]> = [
    ["a status poll", { tool: "process_status", args: { id: "p1" } }],
    ["a sub-agent's status", { tool: "agent_status", args: { id: "a1" } }],
    ["a delegated op", { tool: "op_wait", args: { op_id: "op_x" } }],
    ["an app build", { tool: "build_next", args: {} }],
    ["a sleeping shell command", { tool: "bash", args: { command: "sleep 30; cat build.log" } }],
    ["a probe of a local server", { tool: "bash", args: JSON.stringify({ command: "curl -s http://localhost:3000/health" }) }],
  ];

  it.each(WAITS)("200 steps of %s with one unchanged answer do not stop the op", (_what, call) => {
    const op = mkOp("op-waiting");
    learn(op.id, 1);
    evaluateDryStop(op, false);
    expect(stepsUntilStop(op, 200, () => repeat(op.id), stepWaited([call]))).toBeNull();
  });

  it("one waiting call makes the step a wait, whatever ran beside it; work and nothing at all are not waits", () => {
    const read = { tool: "read", args: { path: "a.ts" } };
    expect(stepWaited([read, WAITS[0][1]])).toBe(true);
    expect(stepWaited([read])).toBe(false);
    expect(stepWaited([{ tool: "bash", args: { command: "npm test" } }])).toBe(false);
    expect(stepWaited([])).toBe(false);
  });

  it("a wait between dry steps neither counts nor starts the count again", () => {
    const op = mkOp("op-wait-between");
    learn(op.id, 1);
    evaluateDryStop(op, false);
    expect(stepsUntilStop(op, 50, () => repeat(op.id))).toBeNull();
    expect(stepsUntilStop(op, 200, () => repeat(op.id), true)).toBeNull();
    expect(stepsUntilStop(op, 200, () => repeat(op.id))).toBe(DRY_STEPS - 50);
  });
});

// The rule reads tool results, never which provider answered, so it holds on
// each of them, at every loop-guard tier, on every lane. A provider added to
// PROVIDER_IDS fails here until it has a model in this table.
describe("the dry stop on every provider and lane", () => {
  const MODEL_BY_PROVIDER: Record<(typeof PROVIDER_IDS)[number], string> = {
    codex: "gpt-5.5-codex",
    xai: "grok-4.6",
    openai: "gpt-5.5",
    anthropic: "claude-opus-5-5",
    "anthropic-api": "claude-sonnet-5",
    local: "qwen3:32b",
    "ollama-cloud": "gpt-oss:120b",
    gemini: "gemini-3-pro",
    custom: "some-unknown-model",
  };
  const LANES = ["interactive", "build", "background", "agent"] as const;

  it("has a model for every provider", () => {
    expect(Object.keys(MODEL_BY_PROVIDER).sort()).toEqual([...PROVIDER_IDS].sort());
  });

  it.each(PROVIDER_IDS.flatMap((provider) => LANES.map((lane) => [provider, lane] as const)))("%s on the %s lane stops 80 steps after its last new result", async (provider, lane) => {
    const op = mkOp(`op-${provider}-${lane}`);
    op.lane = lane;
    op.contextPack.routing = { ...op.contextPack.routing, lane, preferredProvider: provider };
    const model = MODEL_BY_PROVIDER[provider];
    // Another query each step, the same answer: new only at the first step.
    const step = async (i: number) => {
      const toolCalls = [{ tool: "search", args: { q: `q-${i}` } }];
      await loopDetectionMiddleware.afterToolExecution!({
        op, provider, model, turnIdx: i, toolCalls, toolResults: [{ content: "no matches", status: "ok" }],
      } as never);
      return evaluatePerTurnStop(op, i, stepWaited(toolCalls));
    };
    for (let i = 0; i < DRY_STEPS; i++) expect((await step(i)).stop).toBe(false);
    expect(await step(DRY_STEPS)).toMatchObject({ stop: true, reason: "dry-checkpoints" });
  });
});

// REGRESSION. Successful committing results are excluded from the novelty SET
// on purpose (a write's "ok" is not information), which meant an op whose
// every turn wrote a NEW file never moved the counter and was stopped as
// "nothing new" with fresh files on disk. Progress is novel results OR novel
// mutation targets; the counter must move on either.
describe("evaluateDryStop — write-only work is progress", () => {
  it("(a) an op that writes a new file every turn is never dry", () => {
    const op = mkOp("op-write-only");
    let n = 0;
    expect(stepsUntilStop(op, 200, () => writeTurn(op.id, `/w/file-${n++}.ts`))).toBeNull();

    const loop = loopOf(op.id);
    // The novelty SET still refuses the write's "ok" text — that exclusion is
    // load-bearing for the cycle detector and must survive this fix.
    expect(loop.seenResultSigs.size).toBe(0);
    expect(loop.seenMutationTargets.size).toBe(200);
    expect(loop.progressTotal).toBe(200);
  });

  it("(b) rewriting ONE scratch file with new bytes every turn is the livelock shape — dry", () => {
    const op = mkOp("op-rewrite-one");
    // The first write is the new target; the 80 after it are not.
    expect(stepsUntilStop(op, 200, () => writeTurn(op.id, "/w/_scratch.html"))).toBe(DRY_STEPS + 1);
    expect(loopOf(op.id).progressTotal).toBe(1);
  });

  it("(c) edit distinct files + an identical `npm test` output every turn is not dry", () => {
    const op = mkOp("op-edit-test");
    let n = 0;
    expect(stepsUntilStop(op, 200, () => editThenTestTurn(op.id, `/w/mod-${n++}.ts`))).toBeNull();

    const loop = loopOf(op.id);
    // The test output was novel exactly once; every later turn's progress
    // came from the edit target alone.
    expect(loop.seenResultSigs.size).toBe(1);
    expect(loop.progressTotal).toBe(1 + 200);
  });
});

describe("evaluateCheckpointStop — spend ceiling", () => {
  it("stops an API-key op when real spend has reached the session budget", () => {
    setBudgets(0, 5);
    spend6Usd("env");
    const op = mkOp("op-spend-session", "env");
    learn(op.id, 1);
    const d = evaluateCheckpointStop(op);
    expect(d).toMatchObject({ stop: true, reason: "spend-ceiling" });
    expect(d.detail).toContain("session");
  });

  it("stops an API-key op when real spend has reached the daily budget", () => {
    setBudgets(5, 0);
    spend6Usd("env", "some-other-session"); // daily is cross-session
    const op = mkOp("op-spend-daily", "env");
    learn(op.id, 1);
    const d = evaluateCheckpointStop(op);
    expect(d).toMatchObject({ stop: true, reason: "spend-ceiling" });
    expect(d.detail).toContain("daily");
  });

  it("reports the daily reason when both budgets are tripped", () => {
    setBudgets(5, 5);
    spend6Usd("env");
    const op = mkOp("op-spend-both", "env");
    learn(op.id, 1);
    expect(evaluateCheckpointStop(op).detail).toContain("daily");
  });

  it("continues while spend is under both budgets", () => {
    setBudgets(10, 10);
    spend6Usd("env");
    const op = mkOp("op-under", "env");
    learn(op.id, 1);
    expect(evaluateCheckpointStop(op)).toMatchObject({ stop: false, reason: null });
  });

  it("is a no-op when the user has explicitly disabled both budgets (0), whatever was spent", () => {
    setBudgets(0, 0);
    spend6Usd("env");
    const op = mkOp("op-nobudget", "env");
    learn(op.id, 1);
    expect(evaluateCheckpointStop(op)).toMatchObject({ stop: false, reason: null });
  });

  // D2. The credential is a PER-OP fact. Two ops in one process, same
  // session, same ledger: the API-key op is stopped, the subscription op is
  // not — and the process-global "last resolved" source is set to the
  // OPPOSITE of each op's own credential, so if the predicate consulted the
  // global instead of the op it would judge both of them wrong.
  it("judges each op on its OWN credential, not the process-global last-resolved source", () => {
    setBudgets(0, 5);
    // Real, billable spend in the shared session — enough to trip the cap.
    spend6Usd("env");

    const apiKeyOp = mkOp("op-api-key", "env");
    const subscriptionOp = mkOp("op-subscription", "oauth");
    learn(apiKeyOp.id, 1);
    learn(subscriptionOp.id, 1);

    noteResolvedAuthSource("oauth"); // global says "subscription" — must not exempt the API-key op
    expect(evaluateCheckpointStop(apiKeyOp)).toMatchObject({ stop: true, reason: "spend-ceiling" });

    noteResolvedAuthSource("env"); // global says "API key" — must not stop the subscription op
    expect(evaluateCheckpointStop(subscriptionOp)).toMatchObject({ stop: false, reason: null });
  });

  // REGRESSION: the carve-out was a hand-rolled `=== "oauth"`, which disagreed
  // with cost-tracker's isBillableSource on `sentinel` — a local model's
  // marginal cost is zero too, yet a sentinel op was stopped for API-key
  // spend booked earlier in the same session. One authority decides.
  it("never stops a local-model (sentinel) op for API-key spend booked earlier in the session", () => {
    setBudgets(0, 5);
    spend6Usd("env"); // real, billable, over the cap
    const localOp = mkOp("op-sentinel", "sentinel");
    const apiKeyOp = mkOp("op-env-sibling", "env");
    learn(localOp.id, 1);
    learn(apiKeyOp.id, 1);
    expect(evaluateCheckpointStop(localOp)).toMatchObject({ stop: false, reason: null });
    expect(evaluateCheckpointStop(apiKeyOp)).toMatchObject({ stop: true, reason: "spend-ceiling" });
  });

  it("never stops a subscription op on spend even when its own records carry the shadow cost", () => {
    setBudgets(5, 5);
    spend6Usd("oauth"); // booked as shadow — costUsd stays $0 by construction
    spend6Usd("env");   // AND real billable spend in the same session
    const op = mkOp("op-oauth-own", "oauth");
    learn(op.id, 1);
    expect(evaluateCheckpointStop(op)).toMatchObject({ stop: false, reason: null });
  });
});

describe("checkpointStopFromEvents — the one record of a stop", () => {
  const ev = (seq: number, type: CanonicalEvent["type"], body: Record<string, unknown> | null): CanonicalEvent =>
    ({ opId: "op-x", seq, type, ts: new Date().toISOString(), body });
  const continuing = (seq: number) => ev(seq, "iteration_checkpoint", { maxTurns: 3, completedTurns: seq, continuing: true });

  it("is null for an op that never reached a checkpoint, or whose latest one continued", () => {
    expect(checkpointStopFromEvents([])).toBeNull();
    expect(checkpointStopFromEvents([ev(1, "state_changed", { from: "running", to: "succeeded", reason: "done" })])).toBeNull();
    expect(checkpointStopFromEvents([continuing(3), continuing(6)])).toBeNull();
  });

  it("returns the LAST checkpoint's stop facts when it did not continue", () => {
    const events = [
      continuing(3),
      ev(4, "iteration_checkpoint", { maxTurns: 3, completedTurns: 9, continuing: false, stopReason: "dry-checkpoints", stopDetail: "two in a row" }),
      ev(5, "state_changed", { from: "running", to: "succeeded", reason: "iteration_checkpoint" }),
    ];
    expect(checkpointStopFromEvents(events)).toEqual({ completedTurns: 9, reason: "dry-checkpoints", detail: "two in a row" });
  });

  it("tolerates a pre-upgrade stop event that carried no reason", () => {
    expect(checkpointStopFromEvents([ev(1, "iteration_checkpoint", { maxTurns: 3, continuing: false })]))
      .toEqual({ completedTurns: null, reason: null, detail: null });
    expect(checkpointStopFromEvents([ev(1, "iteration_checkpoint", { continuing: false, stopReason: "made-up" })])?.reason).toBeNull();
  });

  it("describes the stop with the literal PARTIAL opener, the turn count, the reason and the way forward", () => {
    const line = describeCheckpointStop("op_abc", { completedTurns: 9, reason: "spend-ceiling", detail: "session budget reached" });
    expect(line).toMatch(/^PARTIAL — child op op_abc stopped at a checkpoint after 9 turns \(reason: spend-ceiling: session budget reached\)/);
    expect(line).toContain("op_submit_async");
    expect(describeCheckpointStop("op_abc", { completedTurns: null, reason: null, detail: null }))
      .toMatch(/^PARTIAL — child op op_abc stopped at a checkpoint \(reason: iteration-checkpoint\)/);
  });
});

describe("spend budgets — schema defaults", () => {
  it("default to $15 per session and $75 per day", () => {
    const cfg = configSchema.parse({});
    expect(cfg.sessionBudgetUsd).toBe(15);
    expect(cfg.dailyBudgetUsd).toBe(75);
  });

  it("an explicit 0 still means disabled", () => {
    const cfg = configSchema.parse({ sessionBudgetUsd: 0, dailyBudgetUsd: 0 });
    expect(cfg.sessionBudgetUsd).toBe(0);
    expect(cfg.dailyBudgetUsd).toBe(0);
  });

  it("bind for a DEFAULT-configured API-key user: $16 of session spend stops the op", () => {
    const defaults = configSchema.parse({});
    setRuntimeConfig({ ...loadConfig(), dailyBudgetUsd: defaults.dailyBudgetUsd, sessionBudgetUsd: defaults.sessionBudgetUsd, modelDailyBudgetsUsd: {} });
    // $15 exactly is the ceiling (>=); $16 is over it.
    trackUsage(SESSION, "claude-opus-4-8", "anthropic", 0, 640_000, undefined, "env");
    const op = mkOp("op-default-user", "env");
    learn(op.id, 1);
    const d = evaluateCheckpointStop(op);
    expect(d).toMatchObject({ stop: true, reason: "spend-ceiling" });
    expect(d.detail).toContain("$15.00");
  });

  it("do NOT bind for a DEFAULT-configured subscription user at the same token volume", () => {
    const defaults = configSchema.parse({});
    setRuntimeConfig({ ...loadConfig(), dailyBudgetUsd: defaults.dailyBudgetUsd, sessionBudgetUsd: defaults.sessionBudgetUsd, modelDailyBudgetsUsd: {} });
    trackUsage(SESSION, "claude-opus-4-8", "anthropic", 0, 640_000, undefined, "oauth");
    const op = mkOp("op-default-sub", "oauth");
    learn(op.id, 1);
    expect(evaluateCheckpointStop(op)).toMatchObject({ stop: false, reason: null });
  });
});

/**
 * The op's own token ceiling, as a stop.
 *
 * It used to be a hard failure in worker.ts — `running → failed`, outcome
 * `aborted` — which threw away every turn the op had already paid for. Live
 * case 2026-09-22: a verification pass spent 85,419 of its 80,000 tokens over
 * eight turns, reported `failed` with no verdict, and because a failed
 * verification is deliberately quiet, the spend bought silence.
 *
 * Only the parts that are genuinely decidable without a committed op live
 * here. Whether the ceiling actually TRIPS, and on which turn, depends on real
 * usage summed from persisted turn artifacts — those go through the commit
 * protocol's structural authorization, so hand-written rows read back as zero
 * usage and would make an assertion pass vacuously. That behaviour is proved
 * against a real worker in test/worker-honors-token-budget.test.ts.
 */
describe("the token ceiling predicate", () => {
  function opWithCeiling(id: string, maxTokens: number): Op {
    const op = mkOp(id);
    op.contextPack.budget.maxTokens = maxTokens;
    return op;
  }

  it("is dormant when no ceiling is stamped — 0 means off, not zero tokens allowed", () => {
    // Short-circuits before any usage read, which is what makes this decidable
    // here: context-pack-builder defaults maxTokens to 0 for every op that does
    // not deliberately stamp one.
    expect(evaluateTokenCeiling(opWithCeiling("op-tok-off", 0))).toMatchObject({ stop: false, reason: null });
    expect(evaluateTokenCeiling(opWithCeiling("op-tok-neg", -1))).toMatchObject({ stop: false, reason: null });
    expect(evaluateTokenCeiling(opWithCeiling("op-tok-nan", Number.NaN))).toMatchObject({ stop: false, reason: null });
  });

  it("is PURE — asking it does not move the dry count, which is counted once per step", () => {
    const op = opWithCeiling("op-tok-pure", 80_000);
    learn(op.id, 1);
    evaluateDryStop(op, false);
    const asked = stepsUntilStop(op, 200, () => {
      repeat(op.id);
      for (let i = 0; i < 5; i++) evaluateTokenCeiling(op);
    });
    expect(asked).toBe(DRY_STEPS);
  });

  it("reads back as a recognized stop, so every partial surface renders it", () => {
    // An unrecognized stopReason is dropped to null by checkpointStopFromEvents
    // and the user is told only a turn count, never why it stopped.
    const events: CanonicalEvent[] = [{
      opId: "op-tok-read", seq: 1, type: "iteration_checkpoint", ts: new Date().toISOString(),
      body: { continuing: false, stopReason: "token-ceiling", stopDetail: "budget spent", completedTurns: 8 },
    }];
    const facts = checkpointStopFromEvents(events);
    expect(facts).toMatchObject({ reason: "token-ceiling", completedTurns: 8 });
    expect(describeCheckpointStop("op-tok-read", facts!)).toContain("PARTIAL");
  });
});
