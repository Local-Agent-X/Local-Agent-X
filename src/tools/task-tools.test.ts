/**
 * The step-list store and the tools over it. update_plan is the one writer;
 * task_list and task_get read. Ids are generated, and task_get takes the
 * 8-character prefix task_list prints.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, unlinkSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// task-tools computes its TASKS_PATH from getLaxDir() at module load, so the
// data dir must be set before the first import below. One dir for the file;
// the tasks file is reset between tests.
const DATA_DIR = mkdtempSync(join(tmpdir(), "task-tools-"));
process.env.LAX_DATA_DIR = DATA_DIR;
const TASKS_FILE = join(DATA_DIR, "tasks.json");

const { taskTools, finishCurrentStep } = await import("./task-tools.js");
const tool = (n: string) => taskTools.find((t) => t.name === n)!;
const get = tool("task_get");
const list = tool("task_list");
const plan = tool("update_plan");

/** Stored tasks, written as the store keeps them. */
function seed(tasks: Array<{ id: string; description: string; status?: string; session_id?: string; parent_id?: string; output?: string }>): void {
  const ts = new Date().toISOString();
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(TASKS_FILE, JSON.stringify(tasks.map((t) => ({ status: "pending", created_at: ts, updated_at: ts, ...t }))), "utf-8");
}

beforeEach(() => { try { if (existsSync(TASKS_FILE)) unlinkSync(TASKS_FILE); } catch { /* ignore */ } });
afterEach(() => { try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch { /* win locks */ } });

describe("one writer", () => {
  it("update_plan is the only tool that changes the step list", () => {
    expect(taskTools.map((t) => t.name).sort()).toEqual(["task_get", "task_list", "update_plan"]);
  });
});

describe("task_get — resolves the id within the session", () => {
  it("the 8-character prefix task_list prints resolves to the task", async () => {
    seed([{ id: "0123456789abcdef", description: "build", session_id: "s" }]);
    expect((await list.execute({ _sessionId: "s" })).content).toContain("(01234567)");
    expect((await get.execute({ id: "01234567", _sessionId: "s" })).content).toContain("ID:          0123456789abcdef");
  });

  it("an ambiguous prefix is refused and the candidates named", async () => {
    seed([{ id: "ab-1", description: "one", session_id: "s" }, { id: "ab-2", description: "two", session_id: "s" }]);
    const r = await get.execute({ id: "ab", _sessionId: "s" });
    expect(r.isError).toBe(true);
    expect(r.content).toContain("ab-1, ab-2");
  });

  it("an unknown id names the tools that do find and set steps", async () => {
    const r = await get.execute({ id: "nope", _sessionId: "s" });
    expect(r.isError).toBe(true);
    expect(r.content).toBe('No task with id "nope". task_list shows the ids; update_plan sets the steps.');
  });

  it("another session's task is not found, by id or by prefix", async () => {
    seed([{ id: "theirs", description: "theirs", session_id: "chat-a" }]);
    expect((await get.execute({ id: "theirs", _sessionId: "agent-b" })).isError).toBe(true);
    expect((await get.execute({ id: "the", _sessionId: "agent-b" })).isError).toBe(true);
    expect((await get.execute({ id: "theirs", _sessionId: "chat-a" })).content).toContain("pending");
  });

  it("an empty id names no task instead of taking the session's only task", async () => {
    seed([{ id: "solo", description: "only task", session_id: "s" }]);
    for (const id of ["", "  ", null]) expect((await get.execute({ id, _sessionId: "s" })).content).toBe("Missing required param: id");
  });
});

describe("task_list — session isolation", () => {
  it("does not leak failed tasks from prior worker sessions", async () => {
    seed([
      { id: "old", description: "old failed step", status: "failed", session_id: "agent-old" },
      { id: "current", description: "current step", status: "failed", session_id: "agent-current" },
    ]);
    const scoped = await list.execute({ status: "failed", _sessionId: "agent-current" });
    expect(scoped.content).toContain("current step");
    expect(scoped.content).not.toContain("old failed step");
    const global = await list.execute({ status: "failed", all_sessions: true, _sessionId: "agent-current" });
    expect(global.content).toContain("old failed step");
    expect(global.content).toContain("current step");
  });

  it("empty filters list everything in the session", async () => {
    seed([{ id: "a", description: "one", session_id: "s" }, { id: "b", description: "two", parent_id: "a", session_id: "s" }]);
    expect((await list.execute({ status: "", parent_id: "", _sessionId: "s" })).content).toMatch(/^2 tasks/);
    expect((await list.execute({ parent_id: "a", _sessionId: "s" })).content).toMatch(/^1 tasks/);
  });
});

// The store is one file every session and both processes share. A read that
// failed used to come back empty, and the write after it saved every other
// session's steps away.
describe("the store", () => {
  it("one that does not parse is left as it is, and the change refused", async () => {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(TASKS_FILE, "[{\"id\": \"x\", <<<<<<< ", "utf-8");
    const r = await plan.execute({ items: [{ content: "a", status: "pending" }], _sessionId: "s" });
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/^The step list cannot be read/);
    expect(readFileSync(TASKS_FILE, "utf-8")).toBe("[{\"id\": \"x\", <<<<<<< ");
    expect(finishCurrentStep("s")).toEqual([]);
  });

  it("a write keeps every other session's steps", async () => {
    seed([{ id: "theirs", description: "their step", session_id: "other" }]);
    await plan.execute({ items: [{ content: "mine", status: "in_progress" }], _sessionId: "s" });
    const stored = JSON.parse(readFileSync(TASKS_FILE, "utf-8")) as Array<{ session_id: string }>;
    expect(stored.map((t) => t.session_id).sort()).toEqual(["other", "s"]);
  });

  it("a change waits for the lock another process holds, then refuses rather than write unlocked", async () => {
    await plan.execute({ items: [{ content: "mine", status: "in_progress" }], _sessionId: "s" });
    // A live owner: this process, under a token of its own.
    const lock = `${TASKS_FILE}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, "other-token"), JSON.stringify({ pid: process.pid }), "utf-8");
    try {
      const r = await plan.execute({ advance: true, _sessionId: "s" });
      expect(r.isError).toBe(true);
      expect(r.content).toMatch(/^The step list could not be changed/);
      expect(JSON.parse(readFileSync(TASKS_FILE, "utf-8"))[0].status).toBe("in_progress");
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
});

describe("update_plan — arguments", () => {
  const S = "chat-empty";
  it("refuses a step with empty content, and an empty status is pending", async () => {
    await plan.execute({ items: [{ content: "keep me", status: "in_progress" }], _sessionId: S });
    const refused = await plan.execute({ items: [{ content: "  ", status: "pending" }], _sessionId: S });
    expect(refused.content).toBe("Every step needs its content.");
    const res = await plan.execute({ items: [{ content: "a", status: "" }, { content: "b", status: null }], _sessionId: S });
    expect((res.metadata?.plan as { status: string }[]).map((s) => s.status)).toEqual(["pending", "pending"]);
  });
});

// A caller that must fill every argument sends `items: []` beside
// `advance: true`. That is an advance: the refusal ("items must hold 1 to 20
// steps") cost a step and a resent plan 9 times out of 9 in the 2026-12-11
// scoreboard run.
describe("update_plan — an empty items list beside advance is an advance", () => {
  const S = "chat-plan";
  const steps = [
    { content: "find the references", status: "in_progress" },
    { content: "remove the feature", status: "pending" },
    { content: "run the checks", status: "pending" },
  ];
  const statuses = (r: { metadata?: Record<string, unknown> }) => (r.metadata?.plan as { status: string }[]).map((s) => s.status);

  it("advances the list it has, and keeps every step", async () => {
    await plan.execute({ items: steps, _sessionId: S });
    const res = await plan.execute({ items: [], advance: true, _sessionId: S });
    expect(res.isError).toBeFalsy();
    expect(res.content).toBe("Steps: 1 of 3 done; now: remove the feature.");
    expect(statuses(res)).toEqual(["completed", "in_progress", "pending"]);
    const plain = await plan.execute({ advance: true, _sessionId: S });
    expect(statuses(plain)).toEqual(["completed", "completed", "in_progress"]);
  });

  it("still refuses an empty list with no advance, and a list over the limit", async () => {
    await plan.execute({ items: steps, _sessionId: S });
    for (const args of [{ items: [] }, { items: [], advance: false }]) {
      const res = await plan.execute({ ...args, _sessionId: S });
      expect(res.isError).toBe(true);
      expect(res.content).toBe("items must hold 1 to 20 steps.");
    }
    const tooMany = await plan.execute({ items: Array.from({ length: 21 }, (_, i) => ({ content: `s${i}`, status: "pending" })), advance: true, _sessionId: S });
    expect(tooMany.isError).toBe(true);
    // None of the refusals touched the list.
    expect(statuses(await plan.execute({ advance: true, _sessionId: S }))).toEqual(["completed", "in_progress", "pending"]);
  });

  it("a list that names steps still replaces the plan, advance or not", async () => {
    await plan.execute({ items: steps, _sessionId: S });
    const res = await plan.execute({ items: [{ content: "only step", status: "in_progress" }], advance: true, _sessionId: S });
    expect(statuses(res)).toEqual(["in_progress"]);
  });
});
