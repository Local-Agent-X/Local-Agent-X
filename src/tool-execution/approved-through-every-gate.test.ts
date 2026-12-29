// A call the owner approved from their inbox either runs or waits there again,
// whichever gate it meets on the way; one a standing rule refuses is closed
// with the reason, pinned. The calls are parked by the run that made them, a
// chat, a scheduled job or an agent's, with the operation id a real one has:
// two review holds keyed on it once used up a yes that no test had.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchApprovedCall, type ApprovedCallDeps } from "./approved-call.js";
import { executeToolCalls } from "./execute-tool.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { saveProfileName } from "../autonomy/profile-store.js";
import { FLOOR_LINES } from "./owner-yes.js";
import { activeChats, type ActiveChat } from "../chat-ws/state.js";
import { inboxStore } from "../inbox/index.js";
import { approveInboxItem } from "../inbox/approvals.js";
import { _resetPublishGateForTests, _setPublishGateDepsForTests } from "./publish-review-gate.js";
import { _resetCommitReviewForTests } from "./commit-review-gate.js";
import { dedupRecord } from "./dedup-cache.js";
import { circuitArgsSig, recordCircuitFailure, resetAllCircuits } from "../circuit-breaker.js";
import { setHeapStatsForTests } from "./heap-guard.js";
import { getToolRateLimiter } from "./rate-limiter.js";
import { getRuntimeConfig, setRuntimeConfig } from "../config.js";
import { blocked, err, needsUser, tryLater } from "../tools/result-helpers.js";
import { EventBus } from "../event-bus.js";
import { SandboxProofPendingError, SANDBOX_STILL_CHECKING } from "../sandbox/index.js";
import { cageNotReady } from "../tools/caged-spawn.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import type { CallContext } from "./context.js";
import type { ChangeSet } from "../publish-review/change-set-types.js";
import type { PublishReviewRun } from "../canonical-loop/public/publish-review.js";
import type { ToolDefinition } from "../types.js";

let checking = false;
const sandbox = vi.hoisted(() => ({ pending: false }));
vi.mock("../sandbox/index.js", async (original) => {
  const real = await original<typeof import("../sandbox/index.js")>();
  return { ...real, getSandboxStatus: () => ({ ...real.getSandboxStatus(), ...(sandbox.pending ? { proofPending: true, delegatedShellAllowed: false } : {}) }) };
});
const builds = vi.hoisted(() => ({ running: [] as Array<{ projectDir: string; opId: string }> }));
vi.mock("../auto-build/orchestrator/manager.js", async (original) => ({ ...await original<object>(), listActive: () => builds.running }));

const POST = { url: "https://api.example.test/v1/reports", method: "POST", body: "{}" };
const prev = process.env.LAX_DATA_DIR;
let dir: string;
let n = 0;
let ran: string[];
/** What the stub tool answers with instead of running, once. */
let answer: (() => Awaited<ReturnType<ToolDefinition["execute"]>> | null) | null;

const stub = (name: string, says: (args: Record<string, unknown>) => string): ToolDefinition => ({
  name, description: "stub", parameters: { type: "object", properties: {} },
  execute: async (args: Record<string, unknown>) => {
    const other = answer?.();
    if (other) return other;
    ran.push(says(args));
    return { content: "done" };
  },
} as unknown as ToolDefinition);
const TOOLS = [stub("bash", (a) => String(a.command)), stub("write", (a) => `${String(a.path)}: ${String(a.content)}`), stub("http_request", (a) => String(a.url))];

/** The three kinds of run that park a call, each with its session and context. */
const RUNS = { chat: "local", job: "cron", agent: "delegated" } as const satisfies Record<string, CallContext>;
type Run = keyof typeof RUNS;
const EVERY_RUN = Object.keys(RUNS) as Run[];

beforeAll(() => setAriRequired(false));
afterAll(() => setAriRequired(true));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-every-gate-"));
  mkdirSync(join(dir, "workspace"));
  process.env.LAX_DATA_DIR = dir;
  saveProfileName("Normal");
  ran = []; answer = null; n++;
});
afterEach(() => {
  _setPublishGateDepsForTests(null);
  _resetPublishGateForTests();
  _resetCommitReviewForTests();
  resetAllCircuits();
  activeChats.clear();
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const waiting = () => inboxStore().list().filter((i) => i.kind === "approval" && i.needsYou && i.resolvedAt === undefined);
const sessionOf = (run: Run) => (run === "job" ? `cron-gates${n}-1700000000000` : `${run}-gates-${n}`);

/** The call as that run makes it, with nobody watching: it ends in the inbox. */
async function parked(run: Run, name: string, args: Record<string, unknown>): Promise<string> {
  const sessionId = sessionOf(run), operationId = `op_gates_${run}_${n}`;
  writeOp({
    id: operationId, type: run === "job" ? "scheduled_mission" : run === "chat" ? "chat_turn" : "freeform", task: "Send the numbers", contextPack: {} as Op["contextPack"], lane: "background",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private", status: "running", createdAt: new Date().toISOString(), attemptCount: 0, model: "qwen3.6:27b",
  } as Op);
  if (run === "chat") activeChats.set(sessionId, { sessionId, done: false } as unknown as ActiveChat);
  const answered = await executeToolCalls([{ id: `c-${n}`, name, arguments: JSON.stringify(args) }], new Map(TOOLS.map((t) => [t.name, t])),
    undefined as never, undefined, undefined, undefined, undefined, sessionId, undefined, undefined, undefined, undefined, operationId, RUNS[run]);
  activeChats.clear();
  expect(ran).toEqual([]);
  expect(waiting(), `the run was told: ${JSON.stringify(answered)}`).toHaveLength(1);
  expect(waiting()[0].deferredCall).toMatchObject({ opId: operationId, sessionId, callContext: RUNS[run] });
  return waiting()[0].id;
}
const approve = (id: string, over: Partial<ApprovedCallDeps> = {}) => approveInboxItem(id, {
  hasTool: () => true, run: (call, itemId, shown) => dispatchApprovedCall(call, itemId, shown, { tools: TOOLS, security: undefined as never, ...over }),
});

const PUSH = { command: "git push origin main" };
const finding = (severity: "red" | "amber") => ({ severity, location: "a.sql:3", problem: `a ${severity} problem`, why: "w", fix: "f" });
/** What the review of the next push says. */
function review(verdict: "GREEN" | "AMBER" | "RED" | null, fingerprint: string): void {
  const change = {
    parts: [{
      kind: "git-push", label: "git push origin main", repoRoot: "/repo", refs: [{ remoteRef: "refs/heads/main", localRef: "refs/heads/main", status: "new", newSha: "c".repeat(40) }],
      baseLabel: "origin/main", commits: [{ sha: "c".repeat(40), subject: "s" }], commitsTruncated: false, files: [{ status: "A", path: "a.sql" }], fileDiffs: [], diffTruncated: false, includesWorkingTree: false, identity: fingerprint,
    }], unknown: [], fingerprint,
  } as unknown as ChangeSet;
  const parsed = verdict === null ? { ok: false, reason: "it ran out of time" } : { ok: true, verdict, findings: verdict === "GREEN" ? [] : [finding(verdict === "RED" ? "red" : "amber")] };
  _setPublishGateDepsForTests({ computeChangeSet: async () => change, runReview: async () => ({ opId: "op_review", parsed }) as PublishReviewRun, recall: () => [], summarize: () => "1 commit" });
}

describe("a publish whose review is worse by the time it is approved", () => {
  it.each(EVERY_RUN)("amber: the yes stands, and it runs (%s)", async (run) => {
    review("GREEN", "fp-1");
    const id = await parked(run, "bash", PUSH);
    review("AMBER", "fp-2");
    expect(await approve(id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
    expect(waiting()).toEqual([]);
  });

  it.each(EVERY_RUN)("red: it waits again with what the review found, and that yes runs it (%s)", async (run) => {
    review("GREEN", "fp-1");
    const id = await parked(run, "bash", PUSH);
    review("RED", "fp-2");
    const again = await approve(id);
    expect(again).toMatchObject({ waits: true, resultId: waiting()[0]?.id });
    expect(ran).toEqual([]);
    expect(waiting()[0].body).toContain("a red problem");
    expect(waiting()[0].body).toContain(FLOOR_LINES.override);
    expect(await approve(waiting()[0].id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
  });
});

/** What the gate says, driven as it is met, and how it is over. */
const IN_A_MOMENT: Record<string, { run?: Run; tool?: string; args?: () => Record<string, unknown>; security?: ApprovedCallDeps["security"]; says: string; meet: (id: string) => () => void }> = {
  "rate-limit": {
    says: "Try again in", meet: () => {
      const limiter = getToolRateLimiter();
      limiter.setLimit("http_request", 1, 60_000);
      limiter.record("http_request", sessionOf("job"));
      return () => limiter.setLimit("http_request", 1_000, 60_000);
    },
  },
  "circuit-breaker": {
    says: "Try again in", meet: (id) => {
      const sig = circuitArgsSig(JSON.stringify(inboxStore().get(id)!.deferredCall!.args));
      for (let i = 0; i < 10; i++) recordCircuitFailure(sessionOf("job"), "http_request", "down", sig);
      return resetAllCircuits;
    },
  },
  "heap-guard": {
    says: "short of memory", meet: () => { setHeapStatsForTests(() => ({ used_heap_size: 99, heap_size_limit: 100 })); return () => setHeapStatsForTests(null); },
  },
  // A worker's shell while the cage proves itself: the security layer refuses it.
  security: {
    tool: "bash", args: () => PUSH, says: "checking its sandbox", security: {
      evaluate: () => (checking ? { allowed: false, reason: "waits for the sandbox", tryLater: SANDBOX_STILL_CHECKING } : { allowed: true, reason: "" }),
      delegatedShellContained: () => true,
    } as never,
    meet: () => { checking = true; return () => { checking = false; }; },
  },
  sandbox: {
    tool: "bash", args: () => PUSH, says: "checking its sandbox",
    meet: () => { sandbox.pending = true; return () => { sandbox.pending = false; }; },
  },
  // The command got as far as starting, and the cage was still not ready.
  "cage at the start": {
    tool: "bash", args: () => PUSH, says: "checking its sandbox",
    meet: () => { answer = () => cageNotReady(new SandboxProofPendingError(), err("not started")); return () => { answer = null; }; },
  },
  "app-build": {
    tool: "write", args: () => ({ path: join(dir, "workspace", "apps", "shop", "a.ts"), content: "x" }), says: "A build is writing",
    meet: () => { builds.running = [{ projectDir: join(dir, "workspace", "apps", "shop"), opId: "op_build" }]; return () => { builds.running = []; }; },
  },
  "browser-held-by-user": {
    says: "You have the browser yourself", meet: () => {
      answer = () => tryLater(blocked("held", { layer: "browser-held-by-user", recovery: "wait" }), "You have the browser yourself. Try again once you have handed it back.");
      return () => { answer = null; };
    },
  },
};

describe("a refusal that is over in a moment", () => {
  it.each(Object.entries(IN_A_MOMENT))("%s: the draft waits again, says when to try, rings no phone, and the next yes runs it", async (_layer, { tool = "http_request", args = () => POST, security, says, meet }) => {
    saveProfileName("Safe");
    review("GREEN", "fp-1");
    const id = await parked("job", tool, args());
    const rung: Array<boolean | undefined> = [];
    const onPosted = ({ quiet }: { quiet?: boolean }): void => { rung.push(quiet); };
    EventBus.on("inbox:posted", onPosted);
    const over = meet(id);
    try {
      expect(await approve(id, security ? { security } : {})).toMatchObject({ waits: true, resultId: waiting()[0]?.id });
      expect(ran).toEqual([]);
      expect(waiting()[0].body).toContain("You approved this and it has not run yet.");
      expect(waiting()[0].body).toContain(says);
      expect(rung).toEqual([true]);
    } finally { over(); EventBus.off("inbox:posted", onPosted); }
    expect(await approve(waiting()[0].id, security ? { security } : {})).toMatchObject({ outcome: "ok" });
    expect(ran).toHaveLength(1);
    expect(waiting()).toEqual([]);
  });

  it("a page only a person can answer is asked as often as it takes: a question is not a failure", async () => {
    let id = await parked("job", "http_request", POST);
    answer = () => needsUser(blocked("CAPTCHA", { layer: "browser-human-verification", recovery: "wait" }), "The page wants a person.", [{ kind: "human-check" }]);
    // Each yes here is given to a question that stands again.
    for (let i = 0; i < 8; i++) {
      expect(await approve(id), String(i)).toMatchObject({ waits: true });
      expect(waiting()[0].body).toContain("The page wants a person.");
      id = waiting()[0].id;
    }
    answer = null;
    expect(await approve(id)).toMatchObject({ outcome: "ok" });
  });
});

// Every place that can refuse a call, read from the code, with what becomes of
// an approved one there. A new gate has no row, and fails here until it does.
//   later   over in a moment: back in the inbox (IN_A_MOMENT, driven above)
//   asks    wants a person: back in the inbox (here and approved-draft-never-lost.test.ts)
//   rule    a standing rule or the call itself: closed, pinned, with the reason
//   agent   a hold for the agent that made the call: skipped (driven above)
const GATES: Record<string, "later" | "asks" | "rule" | "agent"> = {
  "running-build-gate.ts app-build": "later",
  "heap-guard.ts heap-guard": "later",
  "enforce-policy.ts circuit-breaker": "later",
  "enforce-policy.ts rate-limit": "later",
  "unattended-shell-gate.ts sandbox": "later",
  "deferred-call.ts approval": "asks",
  "secret-env-approval.ts approval": "asks",
  "require-approval.ts approval": "asks",
  "publish-review-gate.ts approval": "agent",
  "commit-review-gate.ts approval": "agent",
  "dedup-check.ts dedup-cache": "agent",
  "run-sandboxed.ts stale-read-guard": "asks",
  "own-server-change-gate.ts approval": "rule",
  "kernel-block.ts arikernel": "rule",
  "resolve-tool.ts autopilot": "rule",
  "resolve-tool.ts plan-mode": "rule",
  "resolve-tool.ts protected-files": "rule",
  "question-turn-gate.ts question-turn": "rule",
  "egress-gates.ts canary": "rule",
  "egress-gates.ts data-lineage": "rule",
  "egress-gates.ts egress-aggregate": "rule",
  "egress-gates.ts egress-guard": "rule",
  "sensitive-read-taint.ts data-lineage": "rule",
  "shell-block-guidance.ts egress-guard": "rule",
  "enforce-policy.ts hook": "rule",
  "enforce-policy.ts security": "rule",
  "enforce-policy.ts session-policy": "rule",
  "enforce-policy.ts tainted-shell": "rule",
  "held-secret-write-gate.ts security": "rule",
  "worktree-paths.ts sandbox": "rule",
  "learned-protocol-envelope.ts learned-protocol-envelope": "rule",
  "side-effect-journal.ts side-effect-journal": "rule",
  // What it carries never leaves, whoever says yes.
  "restricted-call-gate.ts threat": "rule",
  // The call ran, and only its result is held back.
  "audit-tool-call.ts threat": "rule",
  "audit-tool-call.ts plugin": "rule",
};

describe("every gate a call can meet from the inbox", () => {
  const src = join(__dirname);
  const files = readdirSync(src).filter((f) => f.endsWith(".ts") && !f.includes(".test"));

  it("is one of these", () => {
    const sites = files.flatMap((f) => [...readFileSync(join(src, f), "utf-8").matchAll(/layer: "([a-z-]+)"/g)].map(([, layer]) => `${f} ${layer}`));
    expect([...new Set(sites)].sort()).toEqual(Object.keys(GATES).sort());
  });

  // Marked where the refusal is made. The security layer's (a worker's shell,
  // delegated-worktree-gate.ts) rides its decision; the other two are tools'.
  it("says when to try again wherever it is over in a moment, and each such gate is driven here", () => {
    const later = (root: string): string[] => readdirSync(root, { withFileTypes: true }).flatMap((e) => {
      const path = join(root, e.name);
      if (e.isDirectory()) return later(path);
      return e.name.endsWith(".ts") && !e.name.includes(".test") && /\btryLater\(/.test(readFileSync(path, "utf-8")) ? [e.name] : [];
    });
    const marked = later(join(src, "..")).filter((f) => f !== "result-helpers.ts").sort();
    const driven = [...Object.keys(GATES).filter((g) => GATES[g] === "later").map((g) => g.split(" ")[0]), "user-hold-gate.ts", "caged-spawn.ts"];
    expect(marked).toEqual([...new Set(driven)].sort());
    expect(Object.keys(IN_A_MOMENT).sort()).toEqual([...Object.keys(GATES).filter((g) => GATES[g] === "later").map((g) => g.split(" ")[1]), "browser-held-by-user", "security", "cage at the start"].sort());
  });

  it.each(EVERY_RUN)("a standing rule closes it with the reason, pinned (%s)", async (run) => {
    const id = await parked(run, "http_request", POST);
    const before = getRuntimeConfig();
    setRuntimeConfig({ ...before, enableHttp: false });
    try { expect(await approve(id)).not.toHaveProperty("waits"); } finally { setRuntimeConfig(before); }
    expect(ran).toEqual([]);
    expect(waiting()).toEqual([]);
    expect(inboxStore().list()[0]).toMatchObject({ kind: "job", needsYou: true, body: expect.stringContaining("disabled") });
  });
});

describe("a hold meant for the agent that made the call", () => {
  it("the result of an identical call a moment ago is not this one's", async () => {
    review("GREEN", "fp-1");
    const id = await parked("chat", "bash", PUSH);
    dedupRecord(sessionOf("chat"), "bash", JSON.stringify(PUSH), { msgs: [], allowed: true, resultContent: "pushed before" });
    expect(await approve(id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([PUSH.command]);
  });

  it.each(EVERY_RUN)("a file nobody read is asked about, and that yes writes it (%s)", async (run) => {
    const path = join(dir, "workspace", "notes.md");
    writeFileSync(path, "what is there");
    saveProfileName("Safe");
    const id = await parked(run, "write", { path, content: "new" });
    expect(await approve(id)).toMatchObject({ waits: true });
    expect(ran).toEqual([]);
    expect(waiting()[0].body).toContain("replaces text the agent has not seen");
    expect(await approve(waiting()[0].id)).toMatchObject({ outcome: "ok" });
    expect(ran).toEqual([`${path}: new`]);
  });
});
