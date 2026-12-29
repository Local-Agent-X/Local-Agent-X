// Who judges that an agent is going round in circles. Waiting for a build and
// being stuck are the same calls; only what comes back tells them apart. The
// threat engine once counted calls alone, after they had run: `sleep 60` and
// `gh run view` in turn had their results withheld from the 8th call and the
// turn ended at the 12th (2026-12-28). src/agent-guards/ judges by result, and
// is the only judge. Each turn here goes the way a chat's turn does: the loop
// guards, the real dispatcher with a threat engine, the loop guards again.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "repeated-calls-"));
const prevDataDir = process.env.LAX_DATA_DIR;
process.env.LAX_DATA_DIR = dir;

const { dispatchOne } = await import("../src/tool-execution/dispatch-one.test-helper.js");
const { setAriRequired } = await import("../src/ari-kernel/state.js");
const { ThreatEngine } = await import("../src/threat/threat-engine.js");
const { _clearDedupCacheForTests } = await import("../src/tool-execution/dedup-cache.js");
const { loopDetectionMiddleware } = await import("../src/canonical-loop/middlewares/loop-detection.js");
const { repeatFailureMiddleware } = await import("../src/canonical-loop/middlewares/repeat-failure.js");
const { makeCanonicalLoopContext } = await import("../src/canonical-loop/middlewares/ctx.test-helper.js");
import type { ToolDefinition } from "../src/types.js";

beforeAll(() => setAriRequired(false));
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => {
  setAriRequired(true);
  if (prevDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDataDir;
  rmSync(dir, { recursive: true, force: true });
});

type Step = readonly [tool: string, args: Record<string, unknown>];
let runs = 0;

/** The steps in turn, `turns` in all, each answered by `answer`. */
async function run(steps: readonly Step[], turns: number, answer: (n: number) => string) {
  const session = `repeated-${++runs}`, threatEngine = new ThreatEngine(join(dir, session), session);
  const withheld: number[] = [];
  let ran = 0, nudges = 0;
  for (let n = 0; n < turns; n++) {
    const [name, args] = steps[n % steps.length], said = answer(n);
    const base = { op: { id: `op_${session}`, lane: "interactive" }, model: "claude-opus-5-5", turnIdx: n, toolCalls: [{ toolCallId: `c${n}`, tool: name, args }] };
    const before = await loopDetectionMiddleware.afterModelCall!(makeCanonicalLoopContext(base));
    if (before.kind === "abort") return { ran, withheld, nudges, endedAt: n + 1 };
    if (before.kind === "nudge") nudges++;
    // A chat minutes apart: the 60 s cache of one minute's answers is not what is tested.
    _clearDedupCacheForTests();
    const tool = { name, description: name, parameters: { type: "object", properties: {} }, execute: async () => { ran++; return { content: said }; } } as unknown as ToolDefinition;
    const result = await dispatchOne({ id: `c${n}`, name, args }, { toolMap: new Map([[name, tool]]), security: undefined as never, sessionId: `${session}-${n}`, operationId: `op_${session}`, callContext: "local", threatEngine });
    if (!String(result.content).includes(said)) withheld.push(n + 1);
    const after = makeCanonicalLoopContext({ ...base, toolResults: [{ toolName: name, toolCallId: `c${n}`, content: String(result.content), status: result.isError ? "error" : "ok" }] });
    for (const guard of [loopDetectionMiddleware, repeatFailureMiddleware]) {
      const verdict = await guard.afterToolExecution!(after);
      if (verdict.kind === "abort") return { ran, withheld, nudges, endedAt: n + 1 };
      if (verdict.kind === "nudge") nudges++;
    }
  }
  return { ran, withheld, nudges, endedAt: 0 };
}

const read = (id: string): Step => ["app_read", { app_id: id }];
const WAITS: Array<[string, readonly Step[]]> = [
  ["sleep and gh run view", [["bash", { command: "sleep 60" }], ["bash", { command: "gh run view 42" }]]],
  ["sleep, tail and git status", [["bash", { command: "sleep 30" }], ["bash", { command: "tail -5 build.log" }], ["bash", { command: "git status --short" }]]],
  ["browser scroll and snapshot", [["browser", { action: "scroll", direction: "down" }], ["browser", { action: "snapshot" }]]],
  ["process_status", [["process_status", { id: "p1" }]]],
  ["one read again and again", [read("a")]],
];

describe("work that repeats its calls and gets new answers", () => {
  it.each(WAITS)("%s: every result reaches the agent and nothing ends the turn", async (_what, steps) => {
    expect(await run(steps, 80, (n) => `step ${n + 1} of 80`)).toEqual({ ran: 80, withheld: [], nudges: 0, endedAt: 0 });
  }, 60_000);

  it("a wait whose own answer is always the same goes on while the other one moves", async () => {
    const steps = WAITS[0][1];
    expect(await run(steps, 80, (n) => (n % 2 === 0 ? "(no output)" : `in progress, job ${n} done`))).toEqual({ ran: 80, withheld: [], nudges: 0, endedAt: 0 });
  }, 60_000);

  it("a different call after a long poll is not taken for more of it", async () => {
    const polls = Array.from({ length: 40 }, () => ["process_status", { id: "p1" }] as const);
    const after = Array.from({ length: 5 }, (_, i) => read(`note-${i}`));
    expect(await run([...polls, ...after], 45, (n) => `line ${n}`)).toMatchObject({ ran: 45, withheld: [], endedAt: 0 });
  }, 60_000);
});

// What the threat engine's count claimed to catch, each stuck for real.
describe("the same calls with the same answers", () => {
  it("one call, one answer: warned, then ended, and soon", async () => {
    const stuck = await run([read("a")], 40, () => "nothing new");
    expect(stuck.nudges).toBeGreaterThan(0);
    expect(stuck.endedAt).toBeGreaterThan(0);
    expect(stuck.endedAt).toBeLessThanOrEqual(12);
    expect(stuck.withheld).toEqual([]);
  }, 60_000);

  it.each([
    ["two calls in turn", [read("a"), read("b")]],
    ["three in turn", [read("a"), read("b"), read("c")]],
    ["two tools in turn", [read("a"), ["process_status", { id: "p1" }]]],
    ["five in turn", ["a", "b", "c", "d", "e"].map(read)],
  ] as Array<[string, Step[]]>)("%s: warned by result, with every result delivered", async (_what, steps) => {
    const stuck = await run(steps, 40, () => "nothing new");
    expect(stuck.nudges).toBeGreaterThan(0);
    expect(stuck.withheld).toEqual([]);
  }, 60_000);
});
