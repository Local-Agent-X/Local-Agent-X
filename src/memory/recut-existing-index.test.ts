/**
 * An install from before 2026-12 has files cut the retired ways. After the
 * update (schema v23) each is re-cut once, in the background, by whichever
 * index pass comes first; search answers meanwhile, old facts keep their age,
 * and a pass that is cut short goes on where it stopped.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryIndex } from "./index.js";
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
  memory.indexFile = async (...args) => { if (left-- === 0) throw new Error("killed"); return real(...args); };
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

it("embeds only chunks whose text the old index did not hold", async () => {
  await upgrade(retiredSectionCut);
  const had = new Set(chunkRows().map((r) => r.text));
  const embedder = countingEmbedder();
  memory["embeddingProvider"] = embedder;
  await sync();
  expect(embedder.texts).toBe(chunkRows().filter((r) => !had.has(r.text)).length);
});
