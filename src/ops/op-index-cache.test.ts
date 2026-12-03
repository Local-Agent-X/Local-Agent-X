// The op index keeps its settled ops on disk between runs, so a new process
// reads only the ops that are new or still open. Every start used to re-read
// every op ever run (418 MB on the owner's machine), and a page that asked
// the index before that pass was done paid for it on its own request.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpScanner, opFactsOf, type OpFacts } from "./op-index.js";
import { opIndexFile } from "./op-index-cache.js";
import type { Op, OpStatus } from "./types.js";

let root: string;
let dir: string;
let file: string;
let reads: string[];

function record(id: string, status: OpStatus, extra: Partial<Op> = {}): void {
  mkdirSync(join(dir, id), { recursive: true });
  writeFileSync(join(dir, id, "operation.json"), JSON.stringify({ id, type: "freeform", status, createdAt: "2026-01-01T00:00:00.000Z", ...extra }));
}
function read(id: string): Op | null {
  reads.push(id);
  try { return JSON.parse(readFileSync(join(dir, id, "operation.json"), "utf-8")) as Op; } catch { return null; }
}
/** A scanner as a new process would make it, over the same store and file. */
const startProcess = (version = "v1") =>
  createOpScanner(dir, read, opFactsOf, (op) => !opFactsOf(op).open, () => {}, opIndexFile<OpFacts>(file, version));
/** Let the scanner's delayed save run. */
const saved = () => vi.advanceTimersByTime(5_000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  root = mkdtempSync(join(tmpdir(), "lax-op-index-file-"));
  dir = join(root, "operations");
  file = join(root, "op-index.json");
  mkdirSync(dir);
  reads = [];
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

describe("the op index between runs", () => {
  it("a new process reads only the ops that were open, and answers the settled ones from the file", () => {
    record("op_done", "completed", { sessionId: "chat-a" });
    record("op_failed", "failed");
    record("op_live", "running", { sessionId: "chat-a" });
    startProcess().refresh();
    saved();
    expect(existsSync(file)).toBe(true);

    reads = [];
    const next = startProcess();
    const facts = next.refresh();
    expect(reads).toEqual(["op_live"]);
    expect(facts.get("op_done")).toMatchObject({ status: "completed", open: false, sessionId: "chat-a" });
    expect([...facts.keys()].sort()).toEqual(["op_done", "op_failed", "op_live"]);
  });

  it("keeps an op that settles later, so the run after that does not read it either", () => {
    record("op_a", "running");
    const first = startProcess();
    first.refresh();
    record("op_a", "completed");
    first.refresh();
    saved();
    reads = [];
    startProcess().refresh();
    expect(reads).toEqual([]);
  });

  it("drops a pruned op from the file", () => {
    record("op_old", "completed");
    record("op_kept", "completed");
    const first = startProcess();
    first.refresh();
    saved();
    rmSync(join(dir, "op_old"), { recursive: true, force: true });
    first.refresh();
    saved();
    const entries = JSON.parse(readFileSync(file, "utf-8")).entries as Record<string, unknown>;
    expect(Object.keys(entries)).toEqual(["op_kept"]);
  });

  it("reads the whole store again when the file was saved by a build that keeps other facts", () => {
    record("op_done", "completed");
    startProcess("v1").refresh();
    saved();
    reads = [];
    startProcess("v2").refresh();
    expect(reads).toEqual(["op_done"]);
  });

  it("reads the whole store again when the file will not parse, and starts no new trouble", () => {
    record("op_done", "completed");
    writeFileSync(file, "{ torn");
    expect(startProcess().refresh().get("op_done")).toMatchObject({ status: "completed" });
    expect(reads).toEqual(["op_done"]);
  });

  it("skips an entry in the file that is not a fact record, and reads that op", () => {
    record("op_good", "completed");
    record("op_bad", "completed");
    startProcess().refresh();
    saved();
    const saved1 = JSON.parse(readFileSync(file, "utf-8"));
    saved1.entries.op_bad = { mtimeMs: "x" };
    writeFileSync(file, JSON.stringify(saved1));
    reads = [];
    startProcess().refresh();
    expect(reads).toEqual(["op_bad"]);
  });

  it("keeps the names a running op pre-blesses among its facts", () => {
    record("op_live", "running", { contextPack: { secrets: { allowed: [], preBlessed: ["GH_TOKEN"] } } as unknown as Op["contextPack"] });
    expect(startProcess().refresh().get("op_live")).toMatchObject({ status: "running", preBlessed: ["GH_TOKEN"] });
  });
});
