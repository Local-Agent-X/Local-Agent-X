import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";

import { recallByTime } from "../../index-facts.js";
import { initSchema } from "../../index-schema.js";
import { memoryRecallTool } from "./memory-recall.js";

// Minimal MemoryIndex stub: recall* return nothing (Facts DB empty), so the
// ONLY way the daily log surfaces is the date-window branch reading the file.
function stubMemory(memoryDir: string) {
  return {
    memoryDir,
    recallOpinions: () => [],
    recallByEntity: () => [],
    recallByKind: () => [],
    recallByTime: () => [],
    recallImportsByDate: () => [],
    listNearbyImportDates: () => [],
    reinforceFacts: () => {},
  } as never;
}

describe("memory_recall date-window precedence", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "memory-recall-"));
    writeFileSync(join(dir, "2026-04-16.md"), "## April 16\nShipped the recall fix.");
    writeFileSync(join(dir, "2026-05-07.md"), "## May 7\nPlanned the release.");
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("reads the daily log even when kind is ALSO passed (the Grok/Gemini regression)", async () => {
    // Grok sends kind:"observation" alongside since/until. Old code routed
    // that into recallByKind (date ignored, log never read) → "no memory".
    const tool = memoryRecallTool(stubMemory(dir));
    const res = await tool.execute({
      kind: "observation",
      since: "2026-04-16",
      until: "2026-04-17",
    });
    expect(res.content).toContain("Shipped the recall fix.");
  });

  it("reads the daily log even when entity AND kind are passed (live Grok shape)", async () => {
    // Grok actually sent {entity:"Peter", kind:"experience", since, until} for
    // "what did we do on april 16" — entity used to win and route to
    // recallByEntity (date ignored). Date must dominate entity AND kind.
    const tool = memoryRecallTool(stubMemory(dir));
    const res = await tool.execute({
      entity: "Peter",
      kind: "experience",
      since: "2026-04-16",
      until: "2026-04-17",
    });
    expect(res.content).toContain("Shipped the recall fix.");
  });

  it("reads the daily log for a date-only query (no kind)", async () => {
    const tool = memoryRecallTool(stubMemory(dir));
    const res = await tool.execute({ since: "2026-05-07", until: "2026-05-08" });
    expect(res.content).toContain("Planned the release.");
  });

  it("gives an honest empty answer naming nearby dates when the day has no log", async () => {
    // May 9 has no file; nearest is May 7. Must say so + forbid confabulation,
    // not stay silent (which reads as broken).
    const tool = memoryRecallTool(stubMemory(dir));
    const res = await tool.execute({
      kind: "observation",
      since: "2026-05-09",
      until: "2026-05-10",
    });
    expect(res.content).toContain("No record found for 2026-05-09");
    expect(res.content).toContain("2026-05-07");
    expect(res.content).toMatch(/do NOT invent/i);
    // The actual bug: a single empty date must NOT license "predates history".
    expect(res.content).toMatch(/predates/i);
  });
});

describe("memory_recall reads `until` as that whole day for facts too", () => {
  let dir: string;
  let db: InstanceType<typeof Database>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "memory-recall-facts-"));
    db = new Database(":memory:");
    initSchema(db);
    const save = db.prepare(
      `INSERT INTO facts (kind, content, source_file, timestamp, last_updated) VALUES ('world', ?, 'daily.md', ?, 0)`,
    );
    for (const [content, at] of [
      ["day before", "2026-04-15T23:59:59.999Z"],
      ["midday", "2026-04-16T12:00:00Z"],
      ["last instant", "2026-04-16T23:59:59.999Z"],
      ["next midnight", "2026-04-17T00:00:00Z"],
    ]) save.run(content, Date.parse(at));
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function recall(since: string, until?: string): Promise<string> {
    const memory = Object.assign(stubMemory(dir) as object, {
      recallByTime: (from: Date, to?: Date) => recallByTime(db, from, to),
    });
    return (await memoryRecallTool(memory as never).execute({ since, until })).content;
  }

  it("returns a fact saved at midday when since and until are the same day", async () => {
    const out = await recall("2026-04-16", "2026-04-16");
    expect(out).toContain("midday");
    expect(out).toContain("last instant");
    expect(out).not.toContain("day before");
    expect(out).not.toContain("next midnight");
  });

  it("reads a timestamped until as its whole day, as the daily logs do", async () => {
    const out = await recall("2026-04-16", "2026-04-16T10:00:00Z");
    expect(out).toContain("midday");
    expect(out).not.toContain("next midnight");
  });

  it("keeps an open end without until, and finds nothing when until is an earlier day", async () => {
    expect(await recall("2026-04-16")).toContain("next midnight");
    expect(await recall("2026-04-17", "2026-04-16")).toContain("No record found for 2026-04-17");
  });
});
