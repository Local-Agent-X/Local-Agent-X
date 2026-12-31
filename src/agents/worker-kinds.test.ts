// The chat hands a job to a worker by kind, and the harness owns what the
// kind holds and how it is told to work. On 2026-12-11 the only way to hand
// off code was the team Coder, whose saved tools left four workers unable to
// remove their own probes (docs/proposals/harness-worker-kinds.md).
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WORKER_KINDS, invokeWorkerKind, workerKindCanCall, workerKindDefinition, workerKindRefusal } from "./worker-kinds.js";
import { SKEPTIC_BREAK_GROUNDS } from "../auto-build/chunk-review/skeptic-bar.js";
import { WORKER_KITS } from "../tools/tool-kits.js";
import { toolsTagged } from "../tool-registry.js";
import { createAgentTools } from "./tools.js";
import { registerAgentRunDriver, _resetAgentRunDriverForTest, type AgentRunDriverRequest } from "./runtime.js";
import { Handler } from "../agency/handler.js";
import { setEnforcedPlanMode, _resetEnforcedPlanMode } from "../canonical-loop/public/plan-ledger.js";
import { PLAN_MODE_PHRASE } from "../ops/delegation.js";

beforeEach(() => { _resetAgentRunDriverForTest(); Handler.resetInstance(); });
afterEach(() => { _resetAgentRunDriverForTest(); Handler.resetInstance(); _resetEnforcedPlanMode(); });

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
}

const spawn = (args: Record<string, unknown>) =>
  createAgentTools().find((t) => t.name === "agent_spawn")!.execute({ when_done: "wake_me", ...args }, new AbortController().signal);

describe("a worker kind", () => {
  it("runs as its kit and its own brief, under its kind's name; a kind with reach can search for it", () => {
    for (const kind of WORKER_KINDS) {
      const def = workerKindDefinition(kind);
      const { tools, reach } = WORKER_KITS[kind];
      expect(def.role).toBe(kind);
      expect(def.allowedTools).toEqual(reach.length > 0 ? [...tools, "tool_search"] : [...tools]);
      for (const name of reach) expect(def.systemPrompt).toContain(name);
      expect(def.systemPrompt.length).toBeGreaterThan(40);
    }
    expect(WORKER_KITS.code.reach).toContain("http_request");
  });

  it("no kind's reach holds a tool that starts or schedules other work", () => {
    const forbidden = toolsTagged("delegation", "scheduling");
    for (const kind of WORKER_KINDS) expect(WORKER_KITS[kind].reach.filter((n) => forbidden.includes(n)), kind).toEqual([]);
  });

  it("tells a code worker to stay on its branch, test, and remove its probes", () => {
    const prompt = workerKindDefinition("code").systemPrompt;
    expect(prompt).toMatch(/do not create or switch branches/);
    expect(prompt).toMatch(/never weaken a test/);
    expect(prompt).toMatch(/delete_file/);
  });

  it("tells a reviewer it judges and does not fix", () => {
    expect(workerKindDefinition("review").systemPrompt).toMatch(/you do not fix it/);
  });

  // Held to its task, on the build skeptic's grounds past it (skeptic-bar.ts):
  // a calculator review buried two arithmetic bugs in fourteen polish items.
  it("holds a reviewer to the task, on the skeptic's grounds, with the rest a follow-up", () => {
    const prompt = workerKindDefinition("review").systemPrompt;
    expect(prompt).toMatch(/something the task asks for that the change does not do/);
    for (const ground of SKEPTIC_BREAK_GROUNDS.filter((g) => !/done-when|spec\//.test(g))) expect(prompt).toContain(ground);
    expect(prompt).not.toMatch(/done-when|`spec\/`/);
    expect(prompt).toMatch(/Everything else is a follow-up/);
    expect(prompt).toMatch(/Leave out what you think may be intended/);
    expect(prompt).toMatch(/could not run is a suspicion/);
  });

  it("refuses a code worker with no project folder; the other kinds need none", () => {
    expect(workerKindRefusal("code", {})).toMatch(/needs work_dir/);
    expect(workerKindRefusal("code", { workDir: "C:/proj" })).toBeNull();
    for (const kind of ["research", "review", "read-only"] as const) expect(workerKindRefusal(kind, {})).toBeNull();
    expect(() => invokeWorkerKind("code", "x", {})).toThrow(/needs work_dir/);
  });

  it("starts as a job run holding its kit, with its reach on the request", async () => {
    let received: AgentRunDriverRequest | null = null;
    registerAgentRunDriver(async (req) => { received = req; return { result: "", success: true }; });
    invokeWorkerKind("code", "fix it", { workDir: "C:/proj" });
    await until(() => received !== null);
    expect(received!.toolReach).toEqual(WORKER_KITS.code.reach);
    expect(received!.tools).toContain("tool_search");
    _resetAgentRunDriverForTest();
    received = null;
    registerAgentRunDriver(async (req) => { received = req; return { result: "", success: true }; });
    invokeWorkerKind("review", "check the branch", { parentSessionId: "chat-1" });
    await until(() => received !== null);
    expect(received!.jobRun).toBe(true);
    expect(received!.role).toBe("review");
    expect(received!.templateId).toBeUndefined();
    for (const name of WORKER_KITS.review.tools) expect(received!.tools).toContain(name);
  });

  // Only a code worker changes a repo (owner's ruling, 2026-12-13).
  it("a reviewer sent to a repo reads it in place with a scratch of its own, and nothing merges", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, realpathSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "lax-kind-repo-")));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    let received: AgentRunDriverRequest | null = null;
    registerAgentRunDriver(async (req) => { received = req; return { result: "", success: true }; });
    try {
      invokeWorkerKind("review", "check the change", { workDir: repo });
      await until(() => received !== null);
      expect(received!.workDir).toBeUndefined();
      expect(received!.workRoot).toBe(repo);
      expect(received!.writesOnlyUnder).toMatch(/lax-reader-scratch/);
      expect(received!.mergeGate).toBeFalsy();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("runs on the model and at the level the spawner named for it", async () => {
    let received: AgentRunDriverRequest | null = null;
    registerAgentRunDriver(async (req) => { received = req; return { result: "", success: true }; });
    await spawn({ kind: "review", task: "check the branch", model: "anthropic/claude-fable-5-2", effort: "high" });
    await until(() => received !== null);
    expect(received!.modelOverride).toEqual({ provider: "anthropic", model: "claude-fable-5-2" });
    expect(received!.reasoningEffort).toBe("high");
    expect((await spawn({ kind: "review", task: "x", effort: "max" })).content).toMatch(/effort must be one of/);
  });
});

describe("a task that names a tool its worker cannot call", () => {
  beforeEach(() => { registerAgentRunDriver(async () => ({ result: "", success: true })); });

  // Three read-only workers were told to call http_request (2026-12-31).
  it("starts, and tells the caller at once which tool and which kind can", async () => {
    const said = await spawn({ kind: "read-only", task: "List the invoices. Use http_request on the mail API and then report." });
    expect(said.isError).toBeFalsy();
    expect(said.content).toMatch(/cannot call http_request/);
    expect(said.content).toMatch(/kind `code`/);
    expect(said.content).toMatch(/only talks about it, leave the worker running/);
  });

  it("says nothing when the worker holds the tool, may load it, or none is named", async () => {
    expect((await spawn({ kind: "research", task: "Use web_search to find the price." })).content).not.toMatch(/cannot call/);
    expect((await spawn({ kind: "read-only", task: "Say what the request to the mail API sends." })).content).not.toMatch(/cannot call/);
    expect(workerKindCanCall("code", "http_request")).toBe(true);
  });

  it("the tool's own description says which kinds reach an API, as the kits have it", () => {
    const { description } = createAgentTools().find((t) => t.name === "agent_spawn")!;
    expect(WORKER_KINDS.filter((kind) => workerKindCanCall(kind, "http_request"))).toEqual(["code"]);
    expect(description).toMatch(/the one kind that can load http_request/);
    expect(description).toMatch(/no web, no API/);
  });
});

describe("agent_spawn by kind", () => {
  // A deploy config's security policy was called verified on a build that
  // never reads that file, and committed (2026-12-22). When a review is called
  // for is the agent's judgment on a strong model, so the tool that starts one
  // says when in the text that model reads. The short text a medium or weak
  // tier gets does not: that model quoted the guidance and did not act on it,
  // and the harness reviews its commit itself (commit-review-gate.ts).
  it("says when the agent starts a review itself, and when not, in its full description only", () => {
    const tool = createAgentTools().find((t) => t.name === "agent_spawn")!;
    expect(tool.description).toContain("a change your own check did not run");
    expect(tool.description).toContain("hard to undo");
    expect(tool.description).toContain("not your conclusion");
    expect(tool.description).toContain("needs no reviewer");
    expect(tool.compactDescription).toBe("Start a worker on a task; it reports back when done.");
  });

  it("names the kinds when given one that is not", async () => {
    const res = await spawn({ kind: "coder", task: "x" });
    expect(res.isError).toBe(true);
    expect(res.content).toContain("research, code, review, read-only");
  });

  it("takes kind or agent, not both and not neither", async () => {
    expect((await spawn({ kind: "research", agent: "researcher", task: "x" })).content).toMatch(/not both/);
    expect((await spawn({ task: "x" })).content).toMatch(/Pass kind/);
  });

  it("refuses a code worker without work_dir before starting anything", async () => {
    let started = false;
    registerAgentRunDriver(async () => { started = true; return { result: "", success: true }; });
    const res = await spawn({ kind: "code", task: "fix the parser" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/needs work_dir/);
    expect(started).toBe(false);
  });

  // A planning chat may not change files until its plan is approved, and the
  // run a spawn starts is another session, which the plan-mode gate never saw:
  // the chat could hand a worker the changes it may not make itself.
  it("a chat in plan mode starts no code worker, and is told which kinds it may", async () => {
    setEnforcedPlanMode("planning-chat", true);
    let started = false;
    registerAgentRunDriver(async () => { started = true; return { result: "", success: true }; });
    const res = await spawn({ kind: "code", task: "build the parser", work_dir: "C:/proj", _sessionId: "planning-chat" });
    expect(res.isError).toBe(true);
    expect(res.content).toMatch(/Plan mode is on/);
    expect(res.content).toMatch(/research, review or read-only/);
    expect(started).toBe(false);
    expect(workerKindRefusal("code", { workDir: "C:/proj", parentSessionId: "another-chat" })).toBeNull();
    for (const kind of ["research", "review", "read-only"] as const) expect(workerKindRefusal(kind, { parentSessionId: "planning-chat" })).toBeNull();
  });

  it("a worker a planning chat does start may not change files either; one from any other chat is not held to it", async () => {
    const seen: AgentRunDriverRequest[] = [];
    registerAgentRunDriver((req) => { seen.push(req); return new Promise(() => {}); });
    setEnforcedPlanMode("planning-chat", true);
    await spawn({ kind: "research", task: "find the release date", _sessionId: "planning-chat" });
    await spawn({ kind: "research", task: "find the release date", _sessionId: "building-chat" });
    await until(() => seen.length === 2);
    expect(seen[0].delegation?.inheritedConstraints).toEqual({ prohibitions: ["workspace-write"], phrases: [PLAN_MODE_PHRASE] });
    expect(seen[1].delegation?.inheritedConstraints).toEqual({ prohibitions: [], phrases: [] });
  });

  it("starts a research worker and says so", async () => {
    registerAgentRunDriver(() => new Promise(() => {}));
    const res = await spawn({ kind: "research", task: "find the release date" });
    expect(res.isError).toBeFalsy();
    expect(res.content).toMatch(/Agent spawned: field-agent-/);
    expect(res.content).toMatch(/Role: research/);
  });
});

// A worker sees only what it is started with, so a field agent_spawn takes and
// does not pass on is lost with no error: read here off the started run's task.
describe("what agent_spawn tells the worker", () => {
  const GOAL = "Compare the three booking vendors";
  const DONE_WHEN = "every vendor has a price with a source";
  const RULED_OUT = ["quoting reseller prices", "the archived price list (already tried, it is stale)"];
  const REPORT = "a table of vendors, prices and links";
  const FIELD_WORDS = [DONE_WHEN, ...RULED_OUT, REPORT];

  async function taskReceived(args: Record<string, unknown>): Promise<string> {
    const received: AgentRunDriverRequest[] = [];
    registerAgentRunDriver(async (req) => { received.push(req); return { result: "", success: true }; });
    const res = await spawn({ task: GOAL, ...args });
    expect(res.isError, res.content).toBeFalsy();
    expect(received).toHaveLength(1);
    return received[0].task;
  }

  const workers: Array<[string, Record<string, unknown>]> = [
    ...WORKER_KINDS.map((kind): [string, Record<string, unknown>] => [`a ${kind} worker`, { kind, ...(kind === "code" ? { work_dir: "C:/proj" } : {}) }]),
    ["an agent the user named", { agent: "researcher" }],
  ];

  it.each(workers)("%s gets the goal, what done looks like, what is ruled out and what to report", async (_who, target) => {
    const task = await taskReceived({ ...target, done_when: DONE_WHEN, ruled_out: RULED_OUT, report: REPORT });
    for (const words of [GOAL, ...FIELD_WORDS]) expect(task).toContain(words);
  });

  it("a worker given only a goal gets the goal and nothing around it", async () => {
    expect(await taskReceived({ kind: "research" })).toBe(GOAL);
  });

  it.each([
    ["done_when", DONE_WHEN, [DONE_WHEN]],
    ["ruled_out", RULED_OUT, RULED_OUT],
    ["report", REPORT, [REPORT]],
  ])("%s given alone is the only one added", async (field, value, words) => {
    const task = await taskReceived({ kind: "research", [field]: value });
    expect(task).toContain(GOAL);
    expect(FIELD_WORDS.filter((w) => task.includes(w))).toEqual(words);
  });
});
