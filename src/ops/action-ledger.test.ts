import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

// Which ledger files a read opened. The real read runs.
const openedLedgers = vi.hoisted(() => [] as string[]);
vi.mock("../persistence/durable-jsonl.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../persistence/durable-jsonl.js")>();
  return {
    ...actual,
    readDurableJsonl: ((path: string, ...rest: unknown[]) => {
      openedLedgers.push(basename(path));
      return (actual.readDurableJsonl as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readDurableJsonl,
  };
});

import {
  appendActionLedger,
  readAllEntriesSince,
  readSessionActions,
  recentActions,
  type ActionLedgerEntry,
} from "./action-ledger.js";

let dir: string;
let prevEnv: string | undefined;

function entry(over: Partial<ActionLedgerEntry> = {}): ActionLedgerEntry {
  return {
    ts: "2026-06-06T10:00:00.000Z",
    sessionId: "sess-1",
    opId: "op_chat_turn_1",
    opType: "chat_turn",
    turnIdx: 0,
    task: "do the thing",
    actions: [{ tool: "edit", status: "ok" }],
    terminalReason: "done",
    ...over,
  };
}

beforeEach(() => {
  prevEnv = process.env.LAX_DATA_DIR;
  dir = mkdtempSync(join(tmpdir(), "lax-ledger-"));
  process.env.LAX_DATA_DIR = dir;
});

afterEach(() => {
  if (prevEnv === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = prevEnv;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("action-ledger IO", () => {
  it("round-trips an entry through append → read", () => {
    appendActionLedger(entry());
    const rows = readSessionActions("sess-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].actions[0]).toEqual({ tool: "edit", status: "ok" });
    expect(rows[0].opType).toBe("chat_turn");
  });

  it("skips tool-less turns (no noise)", () => {
    appendActionLedger(entry({ actions: [] }));
    expect(readSessionActions("sess-1")).toHaveLength(0);
    expect(existsSync(join(dir, "action-log"))).toBe(false);
  });

  it("skips entries with no session", () => {
    appendActionLedger(entry({ sessionId: "" }));
    expect(readSessionActions("")).toHaveLength(0);
  });

  it("clips an overlong task", () => {
    appendActionLedger(entry({ task: "x".repeat(500) }));
    const rows = readSessionActions("sess-1");
    expect(rows[0].task!.length).toBeLessThanOrEqual(200);
  });

  it("isolates sessions and slugs path-hostile ids into safe filenames", () => {
    appendActionLedger(entry({ sessionId: "voice/../weird id", actions: [{ tool: "bash", status: "ok" }] }));
    appendActionLedger(entry({ sessionId: "sess-2", actions: [{ tool: "web_search", status: "ok" }] }));
    expect(readSessionActions("sess-2")).toHaveLength(1);
    const files = readdirSync(join(dir, "action-log"));
    expect(files.every(f => !f.includes("/") && !f.includes("..") && !f.includes(" "))).toBe(true);
  });

  it("limit keeps the most recent entries; sinceTs filters by time", () => {
    appendActionLedger(entry({ ts: "2026-06-06T09:00:00.000Z", actions: [{ tool: "a", status: "ok" }] }));
    appendActionLedger(entry({ ts: "2026-06-06T10:00:00.000Z", actions: [{ tool: "b", status: "ok" }] }));
    appendActionLedger(entry({ ts: "2026-06-06T11:00:00.000Z", actions: [{ tool: "c", status: "ok" }] }));

    const lastTwo = readSessionActions("sess-1", { limit: 2 });
    expect(lastTwo.map(e => e.actions[0].tool)).toEqual(["b", "c"]);

    const since = readSessionActions("sess-1", { sinceTs: "2026-06-06T10:30:00.000Z" });
    expect(since.map(e => e.actions[0].tool)).toEqual(["c"]);
  });

  it("recentActions flattens across entries and caps the total", () => {
    appendActionLedger(entry({ actions: [{ tool: "a", status: "ok" }, { tool: "b", status: "error" }] }));
    appendActionLedger(entry({ actions: [{ tool: "c", status: "ok" }] }));
    const flat = recentActions("sess-1", 2);
    expect(flat).toEqual([{ tool: "b", status: "error" }, { tool: "c", status: "ok" }]);
  });
});

// One ledger per session, and a consolidation run wants only what was logged
// since its last one. On a machine with 2,737 ledgers, opening every one of
// them (a lock each) held the event loop for four seconds (2026-12-25).
describe("readAllEntriesSince", () => {
  const WATERMARK = "2026-06-06T10:30:00.000Z";
  const ledgerOf = (sessionId: string): string => join(dir, "action-log", `${sessionId}.jsonl`);
  const lastWrittenAt = (sessionId: string, iso: string): void => utimesSync(ledgerOf(sessionId), new Date(iso), new Date(iso));

  beforeEach(() => {
    appendActionLedger(entry({ sessionId: "sess-idle", opId: "op-old", ts: "2026-05-30T09:00:00.000Z" }));
    lastWrittenAt("sess-idle", "2026-05-30T09:00:01.000Z");
    appendActionLedger(entry({ sessionId: "sess-busy", opId: "op-before", ts: "2026-06-06T10:00:00.000Z" }));
    appendActionLedger(entry({ sessionId: "sess-busy", opId: "op-after", ts: "2026-06-06T11:00:00.000Z" }));
    appendActionLedger(entry({ sessionId: "sess-new", opId: "op-newest", ts: "2026-06-06T12:00:00.000Z" }));
    openedLedgers.length = 0;
  });

  it("returns what every session logged after the given time, oldest first, without opening a ledger not written since", async () => {
    const entries = await readAllEntriesSince(WATERMARK);
    expect(entries.map((e) => e.opId)).toEqual(["op-after", "op-newest"]);
    expect(openedLedgers.sort()).toEqual(["sess-busy.jsonl", "sess-new.jsonl"]);
  });

  it("opens a ledger written just before the given time: a coarse file clock is not read as 'unchanged'", async () => {
    lastWrittenAt("sess-idle", "2026-06-06T10:29:59.000Z");
    await readAllEntriesSince(WATERMARK);
    expect(openedLedgers).toContain("sess-idle.jsonl");
  });

  it("with no time given, reads every ledger", async () => {
    const entries = await readAllEntriesSince("");
    expect(entries.map((e) => e.opId)).toEqual(["op-old", "op-before", "op-after", "op-newest"]);
    expect(openedLedgers).toHaveLength(3);
  });

  it("lets other work run between ledgers when there are many to open", async () => {
    for (let i = 0; i < 40; i++) appendActionLedger(entry({ sessionId: `sess-many-${i}`, opId: `op-m${i}`, ts: "2026-06-06T13:00:00.000Z" }));
    let turns = 0;
    let watching = true;
    const turn = (): void => { if (watching) { turns++; setImmediate(turn); } };
    setImmediate(turn);
    const entries = await readAllEntriesSince(WATERMARK);
    watching = false;
    expect(entries).toHaveLength(42);
    expect(turns).toBeGreaterThanOrEqual(5);
  });
});
