import Database from "better-sqlite3";
import { describe, it, expect } from "vitest";
import { postProcess } from "./post-process.js";
import { DEFAULT_MEMORY_CONFIG, type MemorySearchResult } from "../types.js";

const config = { ...DEFAULT_MEMORY_CONFIG, temporalDecayEnabled: false, mmrEnabled: false };

function hit(snippet: string, path: string, metadata: MemorySearchResult["metadata"], score = 1): MemorySearchResult {
  return { path, startLine: 1, endLine: 1, score, snippet, source: "session", metadata };
}

describe("since", () => {
  const rows = [
    // The older chat ranks higher, as the practice questions did over the debrief.
    hit("practice", "sessions/mobile-a.jsonl", { session_id: "a", datetime: "2026-11-09T19:36:00.000Z" }, 0.99),
    hit("debrief", "sessions/mobile-b.jsonl", { session_id: "b", datetime: "2026-11-10T21:00:00.000Z" }, 0.8),
    hit("old log", "2026-11-01.md", {}, 0.9),
    hit("undated page", "bank/entities/johnson.md", {}, 0.7),
  ];

  it("filters a chat transcript by the day it was said, not by its file name", () => {
    const db = new Database(":memory:");
    const kept = postProcess(db, config, rows, 10, -1, { crossSession: true, since: new Date("2026-11-10") }).map((r) => r.snippet);
    expect(kept).toContain("debrief");
    expect(kept).not.toContain("practice");
    expect(kept).not.toContain("old log");
    expect(kept).toContain("undated page");
    db.close();
  });

  it("filters before the top results are cut", () => {
    const db = new Database(":memory:");
    const kept = postProcess(db, config, rows, 1, -1, { crossSession: true, since: new Date("2026-11-10") }).map((r) => r.snippet);
    expect(kept).toEqual(["debrief"]);
    db.close();
  });
});

// Which hits a date in the words lifts, and which words are not a date.
describe("dates in the query", () => {
  const order = (query: string, rows: MemorySearchResult[], maxResults = 10): Array<[string, number]> => {
    const db = new Database(":memory:");
    const out = postProcess(db, config, rows.map((r) => ({ ...r })), maxResults, -1, { crossSession: true, query });
    db.close();
    return out.map((r) => [r.snippet, Number(r.score.toFixed(2))]);
  };
  const dated = (date: string, score: number) => hit(date, `bank/${date}.md`, { date }, score);
  const undated = hit("undated", "bank/entities/x.md", {}, 0.5);

  it("leaves scores and order alone for a word that only contains a month's name", () => {
    const rows = [undated, dated("2025-03-10", 0.45), dated("2025-05-10", 0.44), dated("2025-08-10", 0.43), dated("2025-12-10", 0.42)];
    const untouched = rows.map((r) => [r.snippet, r.score]);
    for (const query of ["maybe the budget", "marching band", "augustine's confessions", "the decembrist revolt", "mayor", "dismay"]) {
      expect(order(query, rows), query).toEqual(untouched);
    }
  });

  it("leaves a bare 'may' alone: it is more often the verb", () => {
    expect(order("we may move the launch", [undated, dated("2025-05-10", 0.4)])).toEqual([["undated", 0.5], ["2025-05-10", 0.4]]);
  });

  it("lifts hits from a month named without a year, whatever their year, and drops none", () => {
    const rows = [undated, dated("2026-04-10", 0.49), dated("2025-03-10", 0.4), dated("2024-03-10", 0.38)];
    expect(order("the March budget", rows)).toEqual([["2025-03-10", 0.55], ["2024-03-10", 0.53], ["undated", 0.5], ["2026-04-10", 0.49]]);
  });

  it("does not lift a month of every year when a longer number follows the name", () => {
    const rows = [undated, dated("2025-03-10", 0.45), dated("2024-03-10", 0.44)];
    const untouched = rows.map((r) => [r.snippet, r.score]);
    for (const query of ["our march 10000 steps goal", "march 20270314 notes"]) {
      expect(order(query, rows), query).toEqual(untouched);
    }
  });

  it("lifts every month the query names", () => {
    const rows = [undated, dated("2025-03-10", 0.4), dated("2025-04-10", 0.38), dated("2025-06-10", 0.37)];
    expect(order("march and april budget", rows)).toEqual([["2025-03-10", 0.55], ["2025-04-10", 0.53], ["undated", 0.5], ["2025-06-10", 0.37]]);
  });

  it("filters to a month with a year or an ISO day, and lifts its hits over undated ones", () => {
    const rows = [undated, dated("2025-03-14", 0.45), dated("2026-03-14", 0.4)];
    for (const query of ["March 2026 recap", "notes from 2026-03-14"]) {
      expect(order(query, rows), query).toEqual([["2026-03-14", 0.55], ["undated", 0.5]]);
    }
    expect(order("May 2026 recap", [undated, dated("2026-05-02", 0.4)])[0]).toEqual(["2026-05-02", 0.55]);
  });

  it("falls back to the month in any year when 'in <month>' has no hits this year", () => {
    expect(order("what happened in may", [undated, dated("2001-05-10", 0.4), dated("2001-06-10", 0.39)]))
      .toEqual([["2001-05-10", 0.55], ["undated", 0.5], ["2001-06-10", 0.39]]);
  });

  it("lifts a named month inside a range the query gives in other words", () => {
    const lastYear = new Date().getFullYear() - 1;
    const rows = [dated(`${lastYear}-07-10`, 0.5), dated(`${lastYear}-03-10`, 0.4), dated("2001-03-10", 0.49)];
    expect(order("march last year", rows)).toEqual([[`${lastYear}-03-10`, 0.55], [`${lastYear}-07-10`, 0.5]]);
  });

  it("filters to 'last year' without lifting: no day or month is spelled out", () => {
    const lastYear = new Date().getFullYear() - 1;
    expect(order("last year", [undated, dated("2001-03-10", 0.45), dated(`${lastYear}-03-10`, 0.4)]))
      .toEqual([["undated", 0.5], [`${lastYear}-03-10`, 0.4]]);
  });

  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const [otherMonth, otherNumber] = now.getMonth() === 2 ? ["april", "04"] : ["march", "03"];
  const longAgo = `2001-${otherNumber}-10`;

  it("lifts a recent hit for 'recently', and one in a named month on top of that", () => {
    const rows = [undated, dated(today, 0.4), dated(longAgo, 0.4)];
    expect(order("recently", rows)).toEqual([[today, 0.6], ["undated", 0.5], [longAgo, 0.4]]);
    expect(order(`recent ${otherMonth} plans`, rows)).toEqual([[today, 0.6], [longAgo, 0.55], ["undated", 0.5]]);
  });

  it("keeps the recent hit first when the named month's lift ties it at the cap", () => {
    const rows = [dated(longAgo, 0.95), dated(today, 0.9)];
    expect(order(`recent ${otherMonth} plans`, rows)).toEqual([[today, 1], [longAgo, 1]]);
    expect(order(`recent ${otherMonth} plans`, rows, 1)).toEqual([[today, 1]]);
  });
});
