// A call an unattended run could not make without a person is parked in the
// user's inbox as an approval, from every gate that would otherwise refuse
// it, and the run goes on without it. Before this the gates refused the call
// (phase 1 posted a refused-action notice); the model was told to report it
// and the call was simply lost.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireApprovalPhase } from "./require-approval.js";
import { secretEnvGate } from "./secret-env-approval.js";
import { runSandboxedPhase } from "./run-sandboxed.js";
import { attendedRun, buildRunsUnasked, deferUnattendedCall } from "./deferred-call.js";
import { holdSessionStream } from "../chat-ws/broadcast.js";
import { activeChats, type ActiveChat } from "../chat-ws/state.js";
import { executeToolCalls } from "./execute-tool.js";
import { dispatchApprovedCall } from "./approved-call.js";
import { SecurityLayer } from "../security/index.js";
import { inboxStore } from "../inbox/index.js";
import { writeOp } from "../ops/op-store.js";
import { addAsk } from "./standing-asks.js";
import type { OwnerYes } from "./owner-yes.js";
import { ownerYes } from "./owner-yes.test-helper.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { blocked, needsUser } from "../tools/result-helpers.js";
import { callContextOf, userGrantOf } from "./internal-args.js";
import { SecretsStore } from "../secrets.js";
import { gateSecretDestinations } from "../secret-destination-gate.js";
import { setJobSecretPlanSource } from "../cron/job-secret-plan.js";
import type { CallContext, ToolCallContext } from "./context.js";
import type { ToolDefinition, ToolResult } from "../types.js";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-deferred-call-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => { if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev; rmSync(dir, { recursive: true, force: true }); });

function ctx(name: string, args: Record<string, unknown>, callContext: CallContext, sessionId = "cron-job1-1700000000000", over: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    tc: { id: `tc-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
    args, sessionId, callContext, operationId: "op_parked_1", approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
    ...over,
  } as unknown as ToolCallContext;
}

const parked = () => inboxStore().list().filter((i) => i.kind === "approval");

describe("the approval phase's unattended branch", () => {
  it("parks one needs-you approval naming the job, the tool, what it does and why; the model is told it waits there", async () => {
    const c = ctx("write", { path: "notes.md", content: "hello", _sessionId: "cron-job1-1700000000000" }, "cron", undefined, {
      asks: [{ kind: "policy-rule", reason: "this write needs the user's yes", buildRuns: false }], callerRole: "agent",
    });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    const items = parked();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      needsYou: true, link: { sessionId: "cron-job1-1700000000000", opId: "op_parked_1" },
      actions: [{ id: "approve", label: "Approve" }, { id: "decline", label: "Decline" }],
    });
    expect(items[0].title).toBe("Scheduled job wants to run write");
    expect(items[0].body).toContain("Tool: write");
    expect(items[0].body).toContain("Path: notes.md");
    expect(items[0].body).toContain("Other arguments: {\"content\":\"hello\"}");
    expect(items[0].body).toContain("Why it needs you: BLOCKED (unattended): write needs human approval because this write needs the user's yes");
    expect(items[0].deferredCall).toEqual({
      toolName: "write",
      args: { path: "notes.md", content: "hello" },
      callContext: "cron",
      reason: "BLOCKED (unattended): write needs human approval because this write needs the user's yes, but no one is watching this cron run.",
      asks: [{ kind: "policy-rule" }],
      jobLabel: "Scheduled job",
      callerRole: "agent",
      cronJobId: "job1",
      sessionId: "cron-job1-1700000000000",
      opId: "op_parked_1",
    });

    const result = c.result as ToolResult;
    expect(result.status).toBe("blocked");
    expect(result.metadata).toMatchObject({ layer: "approval", deferredTo: items[0].id });
    expect(result.content).toContain("BLOCKED (unattended): write needs human approval because this write needs the user's yes");
    expect(result.content).toContain("waiting in the user's inbox");
    expect(result.content).toContain("continue the rest of the task without it");
    expect(result.content).not.toMatch(/run it from a chat|Autonomous profile/);
    expect(String(c.msgs[0]?.content)).toContain(`deferredTo="${items[0].id}"`);
    // The structured mark the loop guards read (repeat-failure.ts) rides the block record.
    expect((c.msgs[0] as { _block?: { layer: string; deferredTo?: string } })._block).toMatchObject({ layer: "approval", deferredTo: items[0].id });
  });

  it("the same scheduled job parking the same call on two runs is one item; a different call is its own", async () => {
    const run = (startedAt: number, content: string) => ctx("write", { path: "notes.md", content }, "cron", `cron-daily-${startedAt}`, {
      operationId: `op_${startedAt}`, asks: [{ kind: "policy-rule", reason: "needs a person", buildRuns: false }],
    });
    await requireApprovalPhase(run(1700000000000, "a"));
    await requireApprovalPhase(run(1700086400000, "a"));
    expect(parked()).toHaveLength(1);
    expect(parked()[0].deferredCall).toMatchObject({ sessionId: "cron-daily-1700086400000", opId: "op_1700086400000" });
    await requireApprovalPhase(run(1700086400000, "b"));
    expect(parked()).toHaveLength(2);
  });

  it("an attended run and a headless harness run park nothing; the harness keeps the plain refusal", async () => {
    expect(deferUnattendedCall(ctx("write", { path: "x" }, "local", "s1"), "n/a", [])).toBeNull();
    const harness = ctx("write", { path: "x" }, "delegated", "skill-review-1-1", { asks: [{ kind: "policy-rule", reason: "needs a person", buildRuns: false }] });
    expect((await requireApprovalPhase(harness)).kind).toBe("halt");
    expect(parked()).toHaveLength(0);
    expect(harness.result?.metadata?.deferredTo).toBeUndefined();
    expect(String(harness.result?.content)).toContain("run it from a chat");
  });

  // TB2 2026-10-24/29: cards raised in chats driven over the API, with no tab,
  // phone or answering caller attached, waited 300 s each and were refused.
  it("a live chat turn nobody is attached to parks the call at once, labelled as the chat's, and attends again once someone is", async () => {
    const onEvent = () => {};
    const c = ctx("bash", { command: "rm -rf /tmp/build" }, "local", "chat-unwatched", { asks: [{ kind: "policy-rule", reason: "a shell delete needs the user's yes", buildRuns: false }], onEvent });
    // Outside a live turn (a dispatch with its own channel) the card is kept.
    expect(attendedRun(c)).toBe(true);
    activeChats.set("chat-unwatched", { sessionId: "chat-unwatched", done: false } as unknown as ActiveChat);
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    const items = parked();
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe("Chat wants to run bash");
    expect(items[0].deferredCall).toMatchObject({ callContext: "local", jobLabel: "Chat", sessionId: "chat-unwatched" });
    expect(items[0].deferredCall?.reason).toBe("BLOCKED (unattended): bash needs human approval because a shell delete needs the user's yes, but no one is attached to this chat.");
    expect(c.result?.metadata).toMatchObject({ layer: "approval", deferredTo: items[0].id });
    expect(String(c.result?.content)).toContain("waiting in the user's inbox");
    expect(attendedRun(c)).toBe(false);
    const release = holdSessionStream("chat-unwatched");
    try { expect(attendedRun(c)).toBe(true); } finally { release(); activeChats.delete("chat-unwatched"); }
  });
});

// Peter, 2026-11-28: "autonomous cant have workers waiting for us". Thirteen
// of a build worker's writes had been parked in his inbox and sent to his phone.
describe("a build worker's call that needs a person", () => {
  const buildOp = (id: string, buildWorker: boolean, reviewer = false) => {
    const base = {
      id, type: "agent_spawn", task: "Chunk 1/10: Project skeleton", lane: "agent", status: "running", createdAt: new Date().toISOString(),
      contextPack: {
        task: { description: id, successCriteria: [], constraints: [], notWhatToRedo: [] },
        context: { recentTurns: [], referencedFiles: [], memoryHits: [], agentsRules: "" },
        capabilities: {}, budget: { maxIterations: 2, maxTokens: 0, maxWallTimeMs: 0, maxSelfEditCalls: 0 },
        routing: { lane: "agent", ...(buildWorker ? { buildWorker: true } : {}), ...(reviewer ? { buildReviewer: true } : {}) }, secrets: { allowed: [] },
      },
      retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [0] },
    };
    writeOp(base as unknown as Parameters<typeof writeOp>[0]);
  };

  it("is refused with nobody asked: nothing is parked, and the worker is told to name it in its report", async () => {
    buildOp("op_build_worker", true);
    const c = ctx("write", { path: "src/main.tsx", content: "x" }, "delegated", "agent-field-agent-2", {
      operationId: "op_build_worker", asks: [{ kind: "policy-rule", reason: "another agent is changing this file", buildRuns: false }],
    });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()).toEqual([]);
    expect(c.result?.content).toContain("This is an autonomous build: the call will not run and nobody will be asked.");
    expect(c.result?.content).toContain("name it in your chunk report");
    expect(c.result?.content).not.toContain("inbox");
  });

  // Peter, 2026-11-28: "i would rather as many things as possible just run".
  it("runs, unasked, when every reason is one the build settles itself", async () => {
    buildOp("op_build_runs", true);
    const c = ctx("write", { path: ".github/workflows/ci.yml", content: "x" }, "delegated", "agent-field-agent-4", { operationId: "op_build_runs" });
    addAsk(c, "planted-text-in-chat", "Text in what read returned looked like an injected instruction.", true);
    addAsk(c, "control-file", "The agent wants to change a file in its own project that runs on push.", true);
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    expect(parked()).toEqual([]);
  });

  it("is still refused when one of the reasons is the owner's alone", async () => {
    buildOp("op_build_mixed", true);
    const c = ctx("write", { path: "x", content: "x" }, "delegated", "agent-field-agent-5", { operationId: "op_build_mixed" });
    addAsk(c, "planted-text-in-chat", "Text in what read returned looked like an injected instruction.", true);
    addAsk(c, "policy-rule", "A stored secret would go to a destination it has not been sent to before.");
    expect(buildRunsUnasked(c, c.asks ?? [])).toBe(false);
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()).toEqual([]);
    // The order the gates spoke in does not matter.
    const d = ctx("write", { path: "x", content: "x" }, "delegated", "agent-field-agent-6", { operationId: "op_build_mixed" });
    addAsk(d, "policy-rule", "A stored secret would go to a destination it has not been sent to before.");
    addAsk(d, "planted-text-in-chat", "Text in what read returned looked like an injected instruction.", true);
    expect(buildRunsUnasked(d, d.asks ?? [])).toBe(false);
  });

  it("the same reasons do not run for a run that is not a build's worker", async () => {
    buildOp("op_plain_runs", false);
    const c = ctx("write", { path: "x", content: "x" }, "delegated", "agent-field-agent-7", { operationId: "op_plain_runs" });
    addAsk(c, "planted-text-in-chat", "Text in what read returned looked like an injected instruction.", true);
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
  });

  // Shop Helper, 2026-11-29: a skeptic's http_request and a break-it agent's
  // probe write each went to the owner's inbox.
  it("a build's reviewer (skeptic, break-it agent) is refused the same way, never parked", async () => {
    buildOp("op_build_reviewer", false, true);
    const c = ctx("http_request", { url: "http://127.0.0.1:5173/" }, "delegated", "agent-field-agent-11", {
      operationId: "op_build_reviewer", asks: [{ kind: "policy-rule", reason: "this request needs the user's yes", buildRuns: false }],
    });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()).toEqual([]);
    expect(c.result?.content).toContain("This is an autonomous build: the call will not run and nobody will be asked.");
  });

  it("any other delegated run's call is still parked", async () => {
    buildOp("op_plain_agent", false);
    const c = ctx("write", { path: "notes.md", content: "x" }, "delegated", "agent-field-agent-3", {
      operationId: "op_plain_agent", asks: [{ kind: "policy-rule", reason: "this write needs the user's yes", buildRuns: false }],
    });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()).toHaveLength(1);
  });
});

describe("the secret_env gate's unattended branch", () => {
  it("parks the call, secret NAMES only", async () => {
    const session = "delegated-secret-1";
    setSessionProfile(session, "Normal");
    let gate;
    try {
      const c = ctx("bash", { command: "gh release list", secret_env: { GH_TOKEN: "GITHUB_TOKEN" } }, "delegated", session);
      gate = await secretEnvGate(c);
    } finally { clearSessionProfile(session); }
    expect(gate.kind).toBe("blocked");
    const items = parked();
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain("Command: gh release list");
    expect(items[0].body).toContain("needs the user's yes under this profile");
    expect(items[0].deferredCall?.args).toEqual({ command: "gh release list", secret_env: { GH_TOKEN: "GITHUB_TOKEN" } });
    expect(gate.kind === "blocked" && gate.result.metadata?.deferredTo).toBe(items[0].id);
  });
});

describe("the unattended shell gate", () => {
  // An unconfined host nobody acknowledged (a fresh data dir has no
  // acknowledgement), and a run with no work root to scope it.
  const prevSandbox = process.env.LAX_SANDBOX;
  beforeEach(() => { process.env.LAX_SANDBOX = "host"; });
  afterEach(() => { if (prevSandbox === undefined) delete process.env.LAX_SANDBOX; else process.env.LAX_SANDBOX = prevSandbox; });

  // A scheduled run's shell runs where the owner's chat's does (sandbox/index.ts
  // delegatedShellAllowed, 2026-12-13): nothing to park.
  it("a cron run's unscoped shell call on an unacknowledged host runs, and nothing is parked", async () => {
    const tool = { name: "bash", execute: async () => ({ content: "ran" }) } as unknown as ToolDefinition;
    const c = ctx("bash", { command: "npm test" }, "cron", undefined, { tool });
    await runSandboxedPhase(c);
    expect(String(c.result?.content)).toContain("ran");
    expect(parked()).toEqual([]);
  });

  it("an API run's is parked as that, and only a yes to that runs it", async () => {
    const tool = { name: "bash", execute: async () => ({ content: "ran" }) } as unknown as ToolDefinition;
    const args = { command: "npm test" };
    const run = async (given?: OwnerYes) => {
      const c = ctx("bash", { ...args }, "api", "api-shell-1", { tool });
      if (given) getApprovalManager().callGrants.grant("api-shell-1", "bash", args, given);
      await runSandboxedPhase(c);
      return String(c.result?.content);
    };
    expect(await run()).not.toContain("ran");
    expect(parked()[0].deferredCall?.asks).toEqual([{ kind: "unattended-shell" }]);
    expect(await run(ownerYes(["policy-rule"]))).not.toContain("ran");
    expect(await run(ownerYes(["unattended-shell"]))).toContain("ran");
  });

  it("a gate that asks first says it too, so one yes runs the call", async () => {
    const c = ctx("bash", { command: "npm test" }, "api", "api-shell-2", { asks: [{ kind: "policy-rule", reason: "this command needs the user's yes", buildRuns: false }] });
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(parked()[0].deferredCall?.asks).toEqual([{ kind: "policy-rule" }, { kind: "unattended-shell" }]);
    expect(parked()[0].body).toContain("outside the sandbox with no one watching");
  });
});

describe("a scheduled run through the real dispatcher", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  // A Normal-profile scheduled job deleting a file: the profile asks before
  // anything destructive, and nobody is there to ask.
  it("parks the call that needs a card, still runs the next call in the same run, and the user's Approve runs it once", async () => {
    const session = "cron-digest-1700000000000";
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    const target = join(workspace, "old-report.md");
    writeFileSync(target, "stale");
    const security = new SecurityLayer(workspace, "workspace");
    const deleted: string[] = [];
    let listRuns = 0;
    const deleteFile = { name: "delete_file", description: "stub", parameters: { type: "object", properties: {} }, execute: async (a: Record<string, unknown>) => { deleted.push(String(a.path)); return { content: `deleted ${String(a.path)}` }; } } as unknown as ToolDefinition;
    const taskList = { name: "task_list", description: "stub", parameters: { type: "object", properties: {} }, readOnly: true, execute: async () => { listRuns++; return { content: "no tasks" }; } } as unknown as ToolDefinition;
    setSessionProfile(session, "Normal");
    try {
      const msgs = await executeToolCalls(
        [
          { id: "c1", name: "delete_file", arguments: JSON.stringify({ path: target }) },
          { id: "c2", name: "task_list", arguments: "{}" },
        ],
        new Map([["delete_file", deleteFile], ["task_list", taskList]]),
        security, undefined, undefined, undefined, undefined, session,
        undefined, undefined, undefined, undefined, "op_digest_1", "cron",
      );
      const [first, second] = msgs.filter((m) => m.role === "tool").map((m) => String(m.content));
      const item = parked()[0];
      expect(item?.deferredCall).toMatchObject({ toolName: "delete_file", args: { path: target }, cronJobId: "digest" });
      expect(item?.body).toContain(`Path: ${target}`);
      expect(first).toMatch(/^\[blocked, /);
      expect(first).toContain(`deferredTo="${item.id}"`);
      expect(deleted).toEqual([]);
      expect(second).toContain("no tasks");
      expect(listRuns).toBe(1);

      const approved = await dispatchApprovedCall(item.deferredCall!, item.id, item.body, { tools: [deleteFile, taskList], security });
      expect(approved.status).toBe("ok");
      expect(deleted).toEqual([target]);
      expect(parked()).toHaveLength(1);
    } finally { clearSessionProfile(session); }
  });
});

// A gate inside a tool (the browser's sensitive-page, download and CAPTCHA
// gates, the credential fill's first-use ask) cannot reach the inbox itself:
// it marks its refusal needsUser (tools/result-helpers.ts) and the pipeline
// parks that call the way it parks its own gates' refusals.
describe("a gate inside the tool that found no one to ask", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  const stub = (name: string, execute: ToolDefinition["execute"], readOnly = false) =>
    ({ name, description: "stub", parameters: { type: "object", properties: {} }, readOnly, execute }) as unknown as ToolDefinition;
  const taskList = stub("task_list", async () => ({ content: "no tasks" }), true);
  const REASON = "The agent wants to act on a financial account page (click, type or submit). Approve only if you asked for this. (click on https://www.chase.com/pay)";
  const refusal = () => blocked("BLOCKED: The agent wants to act on a financial account page (click, type or submit). Approve only if you asked for this. Explicit approval is unavailable in this run.", {
    layer: "browser-sensitive-page", browserStatus: "approval-required", recovery: "This run cannot ask the user.",
  });

  it("has its needs-you refusal parked, the run goes on, and the user's Approve runs it with the grant", async () => {
    const session = "cron-shop-1700000000000";
    const seen: Array<{ context: string | undefined; grant: string | undefined }> = [];
    const browser = stub("browser", async (a) => {
      seen.push({ context: callContextOf(a), grant: userGrantOf(a, [{ kind: "tool-card" }]) });
      return userGrantOf(a, [{ kind: "tool-card" }]) ? { content: "Clicked: Pay" } : needsUser(refusal(), REASON, { kind: "tool-card" });
    });
    const tools = new Map([["browser", browser], ["task_list", taskList]]);
    const security = new SecurityLayer(join(dir, "workspace"), "workspace");
    const msgs = await executeToolCalls(
      [
        { id: "c1", name: "browser", arguments: JSON.stringify({ action: "click", selector: "#pay" }) },
        { id: "c2", name: "task_list", arguments: "{}" },
      ],
      tools, security, undefined, undefined, undefined, undefined, session,
      undefined, undefined, undefined, undefined, "op_shop_1", "cron",
    );
    expect(seen).toEqual([{ context: "cron", grant: undefined }]);
    const item = parked()[0];
    expect(item?.deferredCall).toMatchObject({ toolName: "browser", args: { action: "click", selector: "#pay" }, cronJobId: "shop", callContext: "cron" });
    expect(item.body).toContain(`Why it needs you: ${REASON}`);
    const [first, second] = msgs.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(first).toMatch(/^\[blocked, /);
    expect(first).toContain(`deferredTo="${item.id}"`);
    expect(first).toContain('layer="approval"');
    expect(first).not.toContain("needsUser");
    expect(second).toContain("no tasks");

    const approved = await dispatchApprovedCall(item.deferredCall!, item.id, item.body, { tools: [browser, taskList], security });
    expect(approved.status).toBe("ok");
    expect(approved.text).toContain("Clicked: Pay");
    expect(seen[1]).toMatchObject({ context: "cron" });
    expect(seen[1]?.grant).toMatch(/^grant-/);
    expect(parked()).toHaveLength(1);
  });

  it("an attended run keeps the tool's own refusal: unparked, and the mark never reaches the model", async () => {
    const browser = stub("browser", async () => needsUser(refusal(), REASON, { kind: "tool-card" }));
    const security = new SecurityLayer(join(dir, "workspace"), "workspace");
    const msgs = await executeToolCalls(
      [{ id: "c1", name: "browser", arguments: JSON.stringify({ action: "click", selector: "#pay" }) }],
      new Map([["browser", browser]]), security, undefined, undefined, undefined, undefined, "chat-1",
      undefined, undefined, undefined, undefined, undefined, "local",
    );
    const rendered = String(msgs.find((m) => m.role === "tool")?.content);
    expect(rendered).toMatch(/^\[blocked, /);
    expect(rendered).toContain('layer="browser-sensitive-page"');
    expect(rendered).not.toContain("deferredTo");
    expect(rendered).not.toContain("needsUser");
    expect(parked()).toHaveLength(0);
  });
});

// A vault secret's send from a scheduled run, through the real gate
// (secret-destination-gate.ts) and the real dispatcher: a pair on the job's
// key plan goes; a pair off it parks, and the item says that Approve runs the
// call AND remembers the pair, which it then does. Every other approval keeps
// the plain "runs once" line.
describe("a scheduled run's vault-secret send", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => { setAriRequired(true); setJobSecretPlanSource(() => undefined); });

  const session = "cron-supa-1700000000000";
  // A stub under a registered name (the dispatcher refuses any other) whose
  // body is what every vault-secret emitter does: run the shared gate.
  const sendTool = (store: SecretsStore) => ({
    name: "browser", description: "stub", parameters: { type: "object", properties: {} }, readOnly: false,
    async execute(a: Record<string, unknown>) {
      const gate = await gateSecretDestinations(
        [{ name: String(a.name), destination: String(a.site), purpose: `Send ${String(a.name)} to ${String(a.site)}` }],
        { store, sessionId: session, toolName: "browser", call: a },
      );
      return gate.allowed ? { content: `sent ${String(a.name)}` } : gate.result;
    },
  }) as unknown as ToolDefinition;
  const send = (tool: ToolDefinition, security: SecurityLayer, args: Record<string, unknown>) => executeToolCalls(
    [{ id: `c-${String(args.name)}`, name: "browser", arguments: JSON.stringify({ action: "secret_send", ...args }) }],
    new Map([["browser", tool]]), security, undefined, undefined, undefined, undefined, session,
    undefined, undefined, undefined, undefined, "op_supa_1", "cron",
  );

  it("sends a planned pair, parks the rest with wording that it will be remembered, and Approve keeps the pair", async () => {
    const store = new SecretsStore(dir);
    store.set("SUPABASE_MGMT_TOKEN", "sbp_x");
    store.set("SUPABASE_FULL_ACCOUNT_TOKEN", "sbp_y");
    setJobSecretPlanSource((jobId) => (jobId === "supa" ? [{ name: "SUPABASE_MGMT_TOKEN", destination: "https://api.supabase.com" }] : undefined));
    const tool = sendTool(store);
    const security = new SecurityLayer(join(dir, "workspace"), "workspace");

    const planned = await send(tool, security, { name: "SUPABASE_MGMT_TOKEN", site: "https://api.supabase.com/v1/projects" });
    expect(String(planned.find((m) => m.role === "tool")?.content)).toContain("sent SUPABASE_MGMT_TOKEN");
    expect(parked()).toHaveLength(0);

    const off = await send(tool, security, { name: "SUPABASE_FULL_ACCOUNT_TOKEN", site: "https://kybhkldvgdezjrwnmmyr.supabase.co/rest/v1" });
    const item = parked()[0];
    expect(String(off.find((m) => m.role === "tool")?.content)).toContain(`deferredTo="${item.id}"`);
    expect(String(off.find((m) => m.role === "tool")?.content)).not.toContain("needsUserGrant");
    expect(item.deferredCall?.grant).toEqual({ kind: "secret-destination", pairs: [{ name: "SUPABASE_FULL_ACCOUNT_TOKEN", destination: "https://kybhkldvgdezjrwnmmyr.supabase.co" }] });
    expect(item.body).toContain("Approve runs this exact call once, now, and remembers that SUPABASE_FULL_ACCOUNT_TOKEN may go to https://kybhkldvgdezjrwnmmyr.supabase.co");
    expect(item.body).not.toContain("sbp_");

    const approved = await dispatchApprovedCall(item.deferredCall!, item.id, item.body, { tools: [tool], security });
    expect(approved.status).toBe("ok");
    expect(store.isDestinationApproved("SUPABASE_FULL_ACCOUNT_TOKEN", "https://kybhkldvgdezjrwnmmyr.supabase.co")).toBe(true);
    // The plan never wrote the vault: its pair is the job's alone.
    expect(store.isDestinationApproved("SUPABASE_MGMT_TOKEN", "https://api.supabase.com")).toBe(false);
  });

  it("any other approval keeps the plain line", async () => {
    const c = ctx("write", { path: "notes.md", content: "x" }, "cron", undefined, { asks: [{ kind: "policy-rule", reason: "needs a yes", buildRuns: false }] });
    await requireApprovalPhase(c);
    expect(parked()[0].body).toContain("Approve runs this exact call once, now. Decline skips it.");
    expect(parked()[0].body).not.toContain("remembers");
  });
});

// With the blanket denial gone, a scheduled run browses its own work and reads
// the public pages the web-access policy allows with no card, and makes images.
describe("a scheduled run's browser and image calls", () => {
  beforeAll(() => setAriRequired(false));
  afterAll(() => setAriRequired(true));

  const session = "cron-site-1700000000000";
  const run = async (opId: string, security: SecurityLayer, tools: Map<string, ToolDefinition>, calls: Array<{ name: string; args: Record<string, unknown> }>) => {
    const msgs = await executeToolCalls(
      calls.map((c, i) => ({ id: `${opId}-c${i}`, name: c.name, arguments: JSON.stringify(c.args) })),
      tools, security, undefined, undefined, undefined, undefined, session,
      undefined, undefined, undefined, undefined, opId, "cron",
    );
    return msgs.filter((m) => m.role === "tool").map((m) => String(m.content));
  };

  it("drives this install's app pages, a localhost dev server and an allowed public host; an unlisted host is refused by policy, not parked", async () => {
    const workspace = join(dir, "workspace");
    mkdirSync(workspace, { recursive: true });
    const security = new SecurityLayer(workspace, "workspace");
    security.egress.setMode("strict");
    security.egress.allow("example.com");
    const visited: string[] = [];
    const browser = { name: "browser", description: "stub", parameters: { type: "object", properties: {} }, execute: async (a: Record<string, unknown>) => { visited.push(String(a.url)); return { content: `Navigated to: ${String(a.url)}` }; } } as unknown as ToolDefinition;
    const out = await run("op_site_browse", security, new Map([["browser", browser]]), [
      { name: "browser", args: { action: "navigate", url: "http://127.0.0.1:7007/apps/calendar/" } },
      { name: "browser", args: { action: "navigate", url: "http://localhost:5173/" } },
      { name: "browser", args: { action: "navigate", url: "https://example.com/docs" } },
      { name: "browser", args: { action: "screenshot" } },
      { name: "browser", args: { action: "navigate", url: "https://evil.example.net/" } },
    ]);
    expect(visited).toEqual(["http://127.0.0.1:7007/apps/calendar/", "http://localhost:5173/", "https://example.com/docs", "undefined"]);
    expect(out.slice(0, 4).every((r) => !/^\[blocked, /.test(r))).toBe(true);
    expect(out[4]).toMatch(/^\[blocked, /);
    expect(out[4]).not.toContain("deferredTo");
    expect(parked()).toHaveLength(0);
  });

  it("makes an image: the run reaches the tool, which decides the engine and what it may bill", async () => {
    const security = new SecurityLayer(join(dir, "workspace"), "workspace");
    const prompts: string[] = [];
    const generate = { name: "generate_image", description: "stub", parameters: { type: "object", properties: {} }, execute: async (a: Record<string, unknown>) => { prompts.push(String(a.prompt)); return { content: "made" }; } } as unknown as ToolDefinition;
    const [out] = await run("op_site_image", security, new Map([["generate_image", generate]]), [{ name: "generate_image", args: { prompt: "a calendar icon" } }]);
    expect(prompts).toEqual(["a calendar icon"]);
    expect(out).toContain("made");
  });
});
