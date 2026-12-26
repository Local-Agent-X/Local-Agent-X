/**
 * An install from before 2026-12 has files cut the retired ways. After the
 * update (schema v23) each is re-cut once, in the background, by whichever
 * index pass comes first; search answers meanwhile, old facts keep their age,
 * and a pass that is cut short goes on where it stopped.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryIndex } from "./index.js";
import { pageRebuiltLine } from "./entity-page-lines.js";
import { dropOldCopies } from "./index-old-copies.js";
import { searchKeyword } from "./index-search/keyword-search.js";
import { UniversalIndex } from "./universal-index.js";
import { countingEmbedder, indexAsBefore, makeCorpus, retiredSectionCut, retiredWindowCut, rewrite, type CorpusFile } from "./chunk-corpus.test-helper.js";

const DAY_MS = 24 * 60 * 60 * 1000;
let dir: string;
let files: CorpusFile[];
let memory: MemoryIndex;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-recut-"));
  files = makeCorpus(dir, 3);
});
afterEach(() => {
  try { memory.close(); } catch {}
  rmSync(dir, { recursive: true, force: true });
});

/** Leave the index as an old install had it, then open it with this version. */
async function upgrade(cut: typeof retiredWindowCut): Promise<void> {
  memory = new MemoryIndex(dir, { minScore: -1 });
  await indexAsBefore(memory, files, cut, Date.now() - 90 * DAY_MS);
  reopen();
}
function reopen(): void {
  memory.close();
  memory = new MemoryIndex(dir, { minScore: -1 });
}
const chunkRows = () => memory["db"].prepare("SELECT id, path, text, start_line, updated_at FROM chunks ORDER BY path, start_line, id").all() as
  Array<{ id: number; path: string; text: string; start_line: number; updated_at: number }>;
const waiting = () => (memory["db"].prepare("SELECT COUNT(*) AS n FROM files WHERE hash = ''").get() as { n: number }).n;
const sync = async () => { memory.markDirty(); await memory.sync(); };

/** What a new install would hold for the same files. */
async function freshTexts(): Promise<string[]> {
  const db = mkdtempSync(join(tmpdir(), "lax-recut-fresh-"));
  const fresh = new MemoryIndex(db);
  try {
    for (const f of files) await fresh.indexFile(f.path, f.source);
    return (fresh["db"].prepare("SELECT text FROM chunks ORDER BY path, start_line, id").all() as Array<{ text: string }>).map((r) => r.text);
  } finally {
    fresh.close();
    rmSync(db, { recursive: true, force: true });
  }
}

describe.each([["windows", retiredWindowCut], ["sections to 3200", retiredSectionCut]] as const)("an index cut into %s", (_name, cut) => {
  it("is re-cut once, by the sync pass, and no old fact reads as new", async () => {
    await upgrade(cut);
    expect(waiting()).toBe(files.length);
    await sync();
    expect(waiting()).toBe(0);
    expect(chunkRows().map((r) => r.text)).toEqual(await freshTexts());
    for (const r of chunkRows()) expect(Math.round((Date.now() - r.updated_at) / DAY_MS)).toBe(90);

    const done = chunkRows();
    await sync();
    await new UniversalIndex(memory).backfillAll();
    reopen(); // the next start does not queue it again
    expect(waiting()).toBe(0);
    await sync();
    expect(chunkRows()).toEqual(done);
  });

  it("a fact added before its file was re-cut does not make the old ones new", async () => {
    await upgrade(cut);
    const page = files.find((f) => f.source === "entity")!;
    rewrite(page.path, page.text.replace("## Facts\n\n", "## Facts\n\n- The new one.\n"));
    await sync();
    const rows = chunkRows().filter((r) => r.path === page.path);
    expect(rows.some((r) => r.text.includes("The new one."))).toBe(true);
    for (const f of page.facts) {
      expect(Math.round((Date.now() - rows.find((r) => r.text.includes(f.line))!.updated_at) / DAY_MS)).toBe(90);
    }
  });

  it("the boot backfill does the same when it comes first", async () => {
    await upgrade(cut);
    await new UniversalIndex(memory).backfillAll();
    expect(waiting()).toBe(0);
    expect(chunkRows().map((r) => r.text)).toEqual(await freshTexts());
    expect(chunkRows().every((r) => Date.now() - r.updated_at > 89 * DAY_MS)).toBe(true);
  });
});

it("opening the database re-cuts nothing, and search answers from the old chunks until a file's turn", async () => {
  await upgrade(retiredWindowCut);
  const before = chunkRows();
  expect(before.length).toBeGreaterThan(0);
  expect(memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks").get()).toEqual({ n: before.length });

  const embedder = countingEmbedder();
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  const embedBatch = embedder.embedBatch;
  embedder.embedBatch = async (texts) => { await held; return embedBatch(texts); };
  memory["embeddingProvider"] = embedder; // attached without its own re-embed pass
  memory.markDirty();
  const pass = memory.sync(); // stuck embedding the first file
  const last = files.find((f) => f.source === "personality")!;
  const hits = await memory.search(last.facts[0].words.join(" "), { maxResults: 5 });
  expect(hits.some((h) => h.path === last.path)).toBe(true);
  release();
  await pass;
  expect(waiting()).toBe(0);
});

it("a pass killed part way goes on from the files it had not done", async () => {
  await upgrade(retiredWindowCut);
  let left = 5;
  const real = memory.indexFile.bind(memory);
  memory.indexFile = async (...args) => { if (left-- <= 0) throw new Error("killed"); return real(...args); };
  await sync();
  expect(waiting()).toBe(files.length - 5);

  reopen();
  const seen: string[] = [];
  const resumed = memory.indexFile.bind(memory);
  memory.indexFile = async (...args) => { seen.push(args[0]); return resumed(...args); };
  await sync();
  expect(seen).toHaveLength(files.length - 5);
  expect(waiting()).toBe(0);
  expect(chunkRows().map((r) => r.text)).toEqual(await freshTexts());
});

it("a file that cannot be indexed stops neither the files after it nor the sweep of removed ones", async () => {
  await upgrade(retiredWindowCut);
  const [bad, gone] = files.filter((f) => f.source === "entity");
  rmSync(gone.path);
  const real = memory.indexFile.bind(memory);
  let broken = true;
  memory.indexFile = async (...args) => { if (broken && args[0] === bad.path) throw new Error("bad file"); return real(...args); };
  await sync();
  expect(memory["db"].prepare("SELECT path FROM files WHERE hash = ''").all()).toEqual([{ path: bad.path }]);
  expect(chunkRows().some((r) => r.path === gone.path)).toBe(false);
  expect(chunkRows().some((r) => r.path === bad.path)).toBe(true);
  broken = false;
  await memory.sync(); // still owed, with nothing marking the index dirty again
  expect(waiting()).toBe(0);
});

it("a rebuilt page's own date line does not make its old facts new", async () => {
  await upgrade(retiredWindowCut);
  const page = files.find((f) => f.source === "entity")!;
  const later = page.text.replace(/\*Page rebuilt: .*\*/, pageRebuiltLine("2026-12-24")).replace("## Facts\n\n", "## Facts\n\n- brand new\n");
  expect(later).toContain("2026-12-24");
  rewrite(page.path, later);
  await sync();
  for (const r of chunkRows().filter((c) => c.path === page.path)) expect(Date.now() - r.updated_at).toBeGreaterThan(89 * DAY_MS);
});

describe("a log an old index holds hundreds of copies of", () => {
  /** A log with no heading; `every` nth entry repeats one short line. */
  const log = (entries: number, every: number) => Array.from({ length: entries }, (_, i) =>
    `[chat-a] [10:00:${i}] did thing ${i} ${"pad ".repeat(20)}${i % every === 0 ? "\n  Status: ok" : ""}`).join("\n");

  it.each([[150, 1], [400, 3], [1000, 10]])("%i entries, one line in every %i: re-cut, and as old as each stretch was", async (entries, every) => {
    rmSync(join(dir, "memory"), { recursive: true });
    const path = join(dir, "memory", "2026-01-05.md");
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    const text = log(entries, every);
    writeFileSync(path, text);
    files = [{ path, source: "daily-log", text, facts: [] }];
    await upgrade(retiredSectionCut);
    // Written as it grew: a longer copy is a younger one, 100 to 50 days old.
    const copies = memory["db"].prepare("SELECT id FROM chunks ORDER BY end_line").all() as Array<{ id: number }>;
    const start = Date.now() - 100 * DAY_MS;
    const setAge = memory["db"].prepare("UPDATE chunks SET updated_at = ? WHERE id = ?");
    copies.forEach(({ id }, i) => setAge.run(Math.round(start + (50 * DAY_MS * i) / copies.length), id));

    await sync();
    expect(waiting()).toBe(0);
    const rows = chunkRows();
    expect(rows.map((r) => r.text)).toEqual(await freshTexts());
    // One reading of the clock: read per row, a millisecond passing between two
    // rows of the same age put them out of order.
    const now = Date.now();
    const ages = rows.map((r) => (now - r.updated_at) / DAY_MS);
    expect(Math.min(...ages)).toBeGreaterThan(49.9);
    // Never younger than it was, and the end of the log younger than its start.
    expect(ages[0]).toBeCloseTo(100, 0);
    expect(ages[ages.length - 1]).toBeLessThan(60);
    expect(ages).toEqual([...ages].sort((a, b) => b - a));
  }, 60_000);
});

it("copies are cleared a little at a time, and search finds the whole log all the while", async () => {
  const text = Array.from({ length: 700 }, (_, i) => `[10:00:${i}] entry word${i} ${"pad ".repeat(20)}`).join("\n");
  const path = join(dir, "memory", "2026-01-06.md");
  files = [{ path, source: "daily-log", text, facts: [] }];
  memory = new MemoryIndex(dir, { minScore: -1 });
  await indexAsBefore(memory, files, retiredSectionCut, 1000);
  const db = memory["db"];
  const copies = () => (db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE path = ?").get(path) as { n: number }).n;
  const had = copies();
  const seen: number[] = [];
  let going = true;
  const watch = () => {
    if (!going) return;
    seen.push(copies());
    for (const w of ["word0", "word350", "word699"]) expect(searchKeyword(db, w, 5, undefined, undefined, "all").length).toBeGreaterThan(0);
    setImmediate(watch);
  };
  setImmediate(watch);
  await dropOldCopies(db, true, memory["hasVec"], path);
  going = false;
  expect(copies()).toBeLessThanOrEqual(33);
  expect(new Set(seen.filter((n) => n > 33 && n < had)).size).toBeGreaterThan(5);
  expect(db.prepare("SELECT DISTINCT updated_at FROM chunks WHERE path = ?").all(path)).toEqual([{ updated_at: 1000 }]);
});

it("embeds only chunks whose text the old index did not hold", async () => {
  await upgrade(retiredSectionCut);
  const had = new Set(chunkRows().map((r) => r.text));
  const embedder = countingEmbedder();
  memory["embeddingProvider"] = embedder;
  await sync();
  expect(embedder.texts).toBe(chunkRows().filter((r) => !had.has(r.text)).length);
});
