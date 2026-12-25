/**
 * The measurements behind the cut each kind of file has (chunk-documents.ts),
 * on a seeded made-up memory folder: how much is stored, whether a fact stays
 * whole and with its heading, and whether keyword search finds it. Vectors here
 * are fake, so this says nothing about how well meaning is matched; for vectors
 * it only counts the text past the 2000 characters the Ollama embedder reads.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryIndex } from "./index.js";
import { chunkMemoryFile, type DocumentSource } from "./chunk-documents.js";
import { makeCorpus, retiredSectionCut, retiredWindowCut, type CorpusFile } from "./chunk-corpus.test-helper.js";
import { searchKeyword } from "./index-search/keyword-search.js";
import type { Chunk } from "./types.js";

/** ollama.ts truncates every text it embeds to this. */
const OLLAMA_READS = 2000;

interface Measure {
  chunks: number; charsPerChunk: number; storedPerSource: number; unreadByOllama: number;
  whole: number; withHeading: number; hitAt1: number; hitAt3: number; hitAt3ByHeading: number;
}

type Cut = (path: string, source: string, text: string) => Chunk[];
const current: Cut = (path, source, text) => chunkMemoryFile(source as DocumentSource, path, text, { maxChunkChars: 1600, overlapChars: 320 });
const CUTS: Record<string, Cut> = { windows: retiredWindowCut, "sections to 3200": retiredSectionCut, current };

const dirs: string[] = [];
const results: Record<string, Record<string, Measure>> = {};

async function measure(cut: Cut, files: CorpusFile[]): Promise<Measure> {
  const dir = mkdtempSync(join(tmpdir(), "lax-cut-bench-"));
  dirs.push(dir);
  const memory = new MemoryIndex(dir);
  try {
    const chunks = files.flatMap((f) => cut(f.path, f.source, f.text));
    for (const f of files) await memory.indexChunksIdempotent(cut(f.path, f.source, f.text), f.path, f.source);
    const facts = files.flatMap((f) => f.facts.map((fact) => ({ ...fact, path: f.path })));
    const share = (test: (f: (typeof facts)[number]) => boolean) => facts.filter(test).length / facts.length;
    const byPath = new Map(files.map((f) => [f.path, chunks.filter((c) => c.path === f.path)]));
    const hit = (words: string[], line: string, k: number) =>
      searchKeyword(memory["db"], words.join(" "), k, undefined, undefined, "all").some((c) => c.text.includes(line));
    const stored = chunks.reduce((n, c) => n + c.text.length, 0);
    return {
      chunks: chunks.length,
      charsPerChunk: Math.round(stored / chunks.length),
      storedPerSource: stored / files.reduce((n, f) => n + f.text.length, 0),
      unreadByOllama: chunks.reduce((n, c) => n + Math.max(0, c.text.length - OLLAMA_READS), 0) / stored,
      whole: share((f) => byPath.get(f.path)!.some((c) => c.text.includes(f.line))),
      withHeading: share((f) => byPath.get(f.path)!.some((c) => c.text.includes(f.line) && c.text.includes(f.heading))),
      hitAt1: share((f) => hit(f.words, f.line, 1)),
      hitAt3: share((f) => hit(f.words, f.line, 3)),
      hitAt3ByHeading: share((f) => hit([...f.words, ...f.heading.split(/\W+/).filter((w) => w.length > 2)], f.line, 3)),
    };
  } finally {
    memory.close();
  }
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "lax-cut-corpus-"));
  dirs.push(dir);
  const files = makeCorpus(dir, 8);
  for (const source of ["entity", "daily-log", "session-summary", "personality"]) {
    results[source] = {};
    for (const [name, cut] of Object.entries(CUTS)) results[source][name] = await measure(cut, files.filter((f) => f.source === source));
  }
}, 120_000);

afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe.each(["entity", "daily-log", "session-summary", "personality"])("the cut of a %s file", (source) => {
  it("keeps every fact whole and with its heading, and keyword search finds it", () => {
    const m = results[source].current;
    expect(m.whole).toBe(1);
    expect(m.withHeading).toBe(1);
    expect(m.hitAt3).toBe(1);
    expect(m.hitAt3ByHeading).toBe(1);
  });

  it("finds facts by keyword no worse than either retired cut", () => {
    const { current: now, windows, "sections to 3200": sections } = results[source];
    expect(now.hitAt1).toBeGreaterThanOrEqual(windows.hitAt1);
    expect(now.hitAt1).toBeGreaterThanOrEqual(sections.hitAt1);
    expect(now.hitAt3ByHeading).toBeGreaterThanOrEqual(windows.hitAt3ByHeading);
  });

  it("stores each character about once, all of it within what the Ollama embedder reads", () => {
    const m = results[source].current;
    expect(m.storedPerSource).toBeLessThan(1.05);
    expect(m.unreadByOllama).toBe(0);
  });
});

it("the retired cuts lose the heading, or repeat a long section over and over", () => {
  expect(results.personality.windows.withHeading).toBeLessThan(1);
  expect(results["daily-log"]["sections to 3200"].storedPerSource).toBeGreaterThan(5);
});
