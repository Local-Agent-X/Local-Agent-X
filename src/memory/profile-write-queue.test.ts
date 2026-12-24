// Profile writers read a file, await an LLM-backed dedupe or compaction, then
// overwrite it. Two in flight lost one's change; withProfileWrite runs them one
// at a time per memory directory. An agent's notes and a project's brief queue
// the same way, each on its own file.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withProfileWrite } from "./profile-write-queue.js";

const dataDir = mkdtempSync(join(tmpdir(), "lax-write-queue-"));
process.env.LAX_DATA_DIR = dataDir;

const { addAgentNote, agentNotesPath } = await import("./agent-notes.js");
const { updateProjectBrief, projectBriefPath } = await import("./project-brief.js");
const { createInternalMemoryContext } = await import("./promotion-gate.js");

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

const memDir = join(dataDir, "memory");
const note = (id: string) => addAgentNote(id, "## Sign-off\n- Cheers", { title: "Steve" });
const brief = (id: string) => {
  const change = "## Goal\n- Ship it";
  return updateProjectBrief(id, change, { memDir, title: "Initech", promotion: createInternalMemoryContext(change, "memory:project-brief", "test") });
};

describe("withProfileWrite", () => {
  it("a second read-modify-write reads what the first one wrote", async () => {
    let file = "base";
    const append = (text: string, waitMs: number) => withProfileWrite("/mem/a", async () => {
      const read = file;
      await tick(waitMs); // the dedupe / compaction call
      file = `${read}+${text}`;
    });
    await Promise.all([append("eot", 20), append("auto-extract", 0)]);
    expect(file).toBe("base+eot+auto-extract");
  });

  it("a failed write does not stall the next, and its error reaches its caller", async () => {
    const order: string[] = [];
    const failing = withProfileWrite("/mem/b", async () => { order.push("first"); throw new Error("blocked"); });
    const next = withProfileWrite("/mem/b", async () => { order.push("second"); return 2; });
    await expect(failing).rejects.toThrow("blocked");
    expect(await next).toBe(2);
    expect(order).toEqual(["first", "second"]);
  });

  it("different memory directories do not wait on each other", async () => {
    const order: string[] = [];
    const slow = withProfileWrite("/mem/c", async () => { await tick(20); order.push("c"); });
    const fast = withProfileWrite("/mem/d", async () => { order.push("d"); });
    await Promise.all([slow, fast]);
    expect(order).toEqual(["d", "c"]);
  });
});

describe("an agent's notes and a project's brief", () => {
  it("wait for a write already running on their own file, and on nothing else", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const holding = [memDir, agentNotesPath("same-id")!, projectBriefPath("same-id", memDir)!]
      .map((path) => withProfileWrite(path, () => held));
    const done: string[] = [];
    const waiting = [note("same-id").then(() => done.push("note")), brief("same-id").then(() => done.push("brief"))];
    await Promise.all([note("other-id"), brief("other-id")]);
    await tick(20);
    expect(done).toEqual([]);
    release();
    await Promise.all([...holding, ...waiting]);
    expect(done.sort()).toEqual(["brief", "note"]);
  });

  it("leave nothing behind in memory once their writes are done", async () => {
    const queues = new Map<Map<unknown, unknown>, unknown[]>();
    const set = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key, value) {
      if (value instanceof Promise && String(key).includes("queue-cleanup")) set.call(queues, this, [...(queues.get(this) ?? []), key]);
      return set.call(this, key, value);
    });
    try {
      await Promise.all([note("queue-cleanup-agent"), note("queue-cleanup-agent"), brief("queue-cleanup-project")]);
    } finally {
      spy.mockRestore();
    }
    await tick(0);
    const queued = [...queues].flatMap(([map, keys]) => keys.map((key) => ({ map, key })));
    expect(queued).toHaveLength(3);
    expect(queued.filter(({ map, key }) => map.has(key))).toEqual([]);
  });
});
