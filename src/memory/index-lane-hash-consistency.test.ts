/**
 * A memory file is indexed from two places: the moment LAX writes it
 * (UniversalIndex) and by the sync pass that notices it changed on disk
 * (index-sync.ts). Both must leave the same chunks, hashes, metadata and
 * stamp, and neither may do the other's work again. They used to cut the file
 * two ways and stamp it two ways, so each pass undid the other's: every file
 * was embedded again and 90-day-old facts read "just now".
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { ATOMIC_WRITE_WITHOUT_WAITING, atomicWriteFileSync } from "../util/json-store.js";
import { MemoryIndex } from "./index.js";
import { getAtlasSignature } from "./index-atlas.js";
import { UniversalIndex } from "./universal-index.js";
import { countingEmbedder, rewrite } from "./chunk-corpus.test-helper.js";

const DAY_MS = 24 * 60 * 60 * 1000;

let tempDir: string;
let memory: MemoryIndex;
let uni: UniversalIndex;

const open = () => {
  const dir = mkdtempSync(join(tmpdir(), "lax-lanes-"));
  mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
  mkdirSync(join(dir, "memory", "session-summaries"), { recursive: true });
  mkdirSync(join(dir, "sessions"), { recursive: true });
  return dir;
};

beforeEach(() => {
  tempDir = open();
  memory = new MemoryIndex(tempDir, { minScore: -1 });
  uni = new UniversalIndex(memory);
});

afterEach(() => {
  try { memory.close(); } catch {}
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

const facts = (tag: string, n: number) => Array.from({ length: n }, (_, i) => `- ${tag} fact line ${i} with some padding text to reach a realistic length.`).join("\n");
const LONG_PAGE = `# Bambu\n\n## Nozzles\n\n- The bambu printer uses hardened nozzles.\n${facts("nozzle", 12)}\n\n## Plates\n\n${facts("plate", 60)}\n\n## Slicer\n\n${facts("slicer", 3)}\n`;
const transcript = [
  { kind: "meta", id: "chat-a", title: "a", createdAt: 1, updatedAt: 2 },
  { kind: "msg", id: "u1", createdAt: "2026-10-28T10:00:00.000Z", message: { role: "user", content: "which nozzle" } },
  { kind: "msg", id: "a1", createdAt: "2026-10-28T10:00:05.000Z", message: { role: "assistant", content: "the hardened one" } },
].map((r) => JSON.stringify(r)).join("\n") + "\n";

/** Each kind of file, and how the write-through path indexes it. */
const KINDS: Array<{ kind: string; path: string; text: string; index: (u: UniversalIndex) => Promise<unknown> }> = [
  { kind: "entity", path: "memory/bank/entities/bambu.md", text: LONG_PAGE, index: (u) => u.indexEntityPage("bambu") },
  { kind: "daily-log", path: "memory/2026-10-28.md", text: `\n${facts("log", 70)}\n`, index: (u) => u.indexDailyLog(new Date("2026-10-28")) },
  { kind: "session-summary", path: "memory/session-summaries/chat-a.md", text: LONG_PAGE, index: (u) => u.indexSessionSummary("chat-a") },
  { kind: "personality", path: "memory/USER.md", text: `\uFEFF${LONG_PAGE.replace(/\n/g, "\r\n")}`, index: (u) => u.indexPersonalityFile("USER.md") },
  { kind: "mind", path: "memory/MIND.md", text: LONG_PAGE, index: (u) => u.indexPersonalityFile("MIND.md") },
  { kind: "session", path: "sessions/chat-a.jsonl", text: transcript, index: (u) => u.indexSessionTranscript("chat-a") },
];

const sync = async (m = memory) => { m.markDirty(); await m.sync(); };
const rows = (m: MemoryIndex, columns = "source, start_line, end_line, text, content_hash, metadata, session_id") =>
  m["db"].prepare(`SELECT ${columns} FROM chunks ORDER BY path, start_line, id`).all() as Array<Record<string, unknown>>;
const stamps = (m: MemoryIndex) => m["db"].prepare("SELECT source, hash FROM files").all();
const backdate = () => memory["db"].prepare("UPDATE chunks SET updated_at = ?, changed_at = NULL").run(Date.now() - 90 * DAY_MS);
const ageDays = (text: string) => {
  const hit = (memory["db"].prepare("SELECT text, updated_at FROM chunks").all() as Array<{ text: string; updated_at: number }>).filter((r) => r.text.includes(text));
  expect(hit).toHaveLength(1);
  return Math.round((Date.now() - hit[0].updated_at) / DAY_MS);
};

describe.each(KINDS)("a $kind file", ({ kind, path, text, index }) => {
  it("comes out the same whichever lane indexes it", async () => {
    writeFileSync(join(tempDir, path), text);
    await index(uni);
    const written = rows(memory);
    expect(written.length).toBeGreaterThan(0);
    expect(new Set(written.map((r) => r.source))).toEqual(new Set([kind]));

    const otherDir = open();
    const other = new MemoryIndex(otherDir, { minScore: -1 });
    try {
      writeFileSync(join(otherDir, path), text);
      await sync(other);
      expect(rows(other)).toEqual(written);
    } finally {
      other.close();
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it("is not indexed again by the other lane, nor by a second pass of either", async () => {
    const embedder = countingEmbedder();
    await memory.setEmbeddingProvider(embedder);
    writeFileSync(join(tempDir, path), text);
    await index(uni);
    const [before, stamped, embedded] = [rows(memory, "id, updated_at"), stamps(memory), embedder.texts];
    for (const pass of [sync, () => index(uni), sync, () => index(uni)]) await pass();
    expect(rows(memory, "id, updated_at")).toEqual(before);
    expect(stamps(memory)).toEqual(stamped);
    expect(embedder.texts).toBe(embedded);
  });
});

/** Both lanes, over a changed entity page. */
const LANES: Array<[string, () => Promise<unknown>]> = [
  ["write-through", () => uni.indexEntityPage("bambu")],
  ["sync", () => sync()],
];

describe.each(LANES)("a change to a 90-day-old page through the %s lane", (_lane, reindex) => {
  const page = () => join(tempDir, "memory/bank/entities/bambu.md");
  const change = async (from: string, to: string) => {
    writeFileSync(page(), LONG_PAGE);
    await reindex();
    backdate();
    const text = readFileSync(page(), "utf-8");
    expect(text).toContain(from);
    rewrite(page(), text.replace(from, to));
    await reindex();
  };

  it("an appended section is fresh and every old fact keeps its age", async () => {
    await change(LONG_PAGE, `${LONG_PAGE}\n## Update\n\n- The spool is humid.\n`);
    expect(ageDays("spool is humid")).toBe(0);
    for (const old of ["hardened nozzles", "plate fact line 0 ", "plate fact line 59 ", "slicer fact line 2 "]) expect(ageDays(old)).toBe(90);
  });

  it.each([["at the top", "## Plates\n\n", "## Plates\n\n- New plate.\n"], ["at the end", "plate fact line 59 with", "plate fact line 59b with a new line\n- plate fact line 59 with"]])(
    "a fact added inside a long section, %s, leaves every old fact its age", async (_where, from, to) => {
      await change(from, to);
      for (let i = 0; i < 60; i++) expect(ageDays(`plate fact line ${i} `)).toBe(90);
      // The new fact shares an old fact's chunk, so it is found but reads as old;
      // changed_at is what says the chunk has something new.
      const changed = memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks WHERE changed_at >= ?").get(Date.now() - DAY_MS) as { n: number };
      expect(changed.n).toBeGreaterThan(0);
    });

  it("CRLF line ends and a byte-order mark change no chunk and no age", async () => {
    await change(LONG_PAGE, `\uFEFF${LONG_PAGE.replace(/\n/g, "\r\n")}`);
    for (const old of ["hardened nozzles", "plate fact line 59 ", "slicer fact line 2 "]) expect(ageDays(old)).toBe(90);
    expect(memory["db"].prepare("SELECT COUNT(*) AS n FROM chunks WHERE changed_at IS NOT NULL").get()).toEqual({ n: 0 });
  });

  it("an edited fact leaves its neighbours their age, in its own section too", async () => {
    await change("uses hardened nozzles", "uses brass nozzles");
    for (const old of ["nozzle fact line 0 ", "plate fact line 0 ", "plate fact line 59 ", "slicer fact line 2 "]) expect(ageDays(old)).toBe(90);
  });
});

it("both lanes at once leave one set of chunks, found once", async () => {
  await memory.setEmbeddingProvider(countingEmbedder());
  writeFileSync(join(tempDir, "memory/bank/entities/bambu.md"), LONG_PAGE);
  await Promise.all([uni.indexEntityPage("bambu"), sync(), uni.indexEntityPage("bambu")]);
  const hashes = rows(memory).map((r) => r.content_hash);
  expect(new Set(hashes).size).toBe(hashes.length);
  const hits = (await memory.search("bambu hardened nozzles", { maxResults: 10 })).filter((h) => h.snippet.includes("uses hardened"));
  expect(hits).toHaveLength(1);
});

it("a file indexed again between a search's two lookups is found once", async () => {
  const embedder = countingEmbedder();
  const embed = embedder.embed;
  // The query is embedded after the keyword lookup and before the vector one.
  embedder.embed = async (text) => { await uni.reindexStore("entity", { force: true }); return embed(text); };
  await memory.setEmbeddingProvider(embedder);
  writeFileSync(join(tempDir, "memory/bank/entities/bambu.md"), LONG_PAGE);
  await sync();
  const ids = rows(memory, "id").map((r) => r.id);
  const hits = await memory.search("hardened nozzles", { maxResults: 20 });
  expect(rows(memory, "id").some((r) => ids.includes(r.id))).toBe(false);
  expect(hits.length).toBeGreaterThan(1);
  expect(new Set(hits.map((h) => h.snippet)).size).toBe(hits.length);
});

it("an older read that finishes last does not put the old text back", async () => {
  const path = join(tempDir, "memory/bank/entities/bambu.md");
  const embedder = countingEmbedder();
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let first = true;
  const embedBatch = embedder.embedBatch;
  embedder.embedBatch = async (texts) => { if (first) { first = false; await held; } return embedBatch(texts); };
  await memory.setEmbeddingProvider(embedder);
  writeFileSync(path, "# Bambu\n\n- old text\n");
  const slow = uni.indexEntityPage("bambu");
  while (first) await new Promise((r) => setTimeout(r, 5));
  rewrite(path, "# Bambu\n\n- new text\n");
  await uni.indexEntityPage("bambu");
  release();
  await slow;
  expect(rows(memory).map((r) => r.text)).toEqual(["# Bambu\n\n- new text"]);
});

it("indexing a page holds no handle on it while other work runs, so the next save can replace it", async () => {
  const path = join(tempDir, "memory/bank/entities/bambu.md");
  writeFileSync(path, LONG_PAGE);
  // An async read is what leaves a handle open between two steps of this process.
  const reads = [vi.spyOn(promises, "readFile"), vi.spyOn(promises, "open")];
  syncBuiltinESMExports();
  try {
    const passes = [uni.indexEntityPage("bambu"), sync()];
    atomicWriteFileSync(path, "# Bambu\n\n- replaced mid-pass\n", undefined, ATOMIC_WRITE_WITHOUT_WAITING);
    await Promise.all(passes);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  } finally {
    for (const read of reads) read.mockRestore();
    syncBuiltinESMExports();
  }
  await sync();
  expect(rows(memory).map((r) => r.text)).toEqual(["# Bambu\n\n- replaced mid-pass"]);
});

it("a forced reindex rewrites every chunk, keeps its age, and redraws the memory atlas", async () => {
  await memory.setEmbeddingProvider(countingEmbedder());
  writeFileSync(join(tempDir, "memory/bank/entities/bambu.md"), LONG_PAGE);
  await uni.indexEntityPage("bambu");
  backdate();
  const ids = rows(memory, "id").map((r) => r.id);
  const drawn = getAtlasSignature(memory["db"]);
  expect(await uni.reindexStore("entity", { force: true })).toBe(ids.length);
  expect(rows(memory, "id").some((r) => ids.includes(r.id))).toBe(false);
  expect(ageDays("hardened nozzles")).toBe(90);
  expect(getAtlasSignature(memory["db"])).not.toBe(drawn);
});

it("a file emptied on disk leaves the index; one that cannot be read keeps its chunks", async () => {
  const path = join(tempDir, "memory/USER.md");
  writeFileSync(path, "# User\n\n- likes tea\n");
  await sync();
  rewrite(path, "\0\0\0");
  await sync();
  expect(rows(memory)).toHaveLength(1);
  rewrite(path, "");
  await sync();
  expect(rows(memory)).toHaveLength(0);
});
